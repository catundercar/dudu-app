// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { GatewayStatusPayload, TokenAnalyticsPayload } from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { GatewaySettingsModal, MachinesModal } from '../../modals';
import { ProjectHeader } from '../../conversation/ProjectHeader';
import { Sidebar } from '../../sidebar';
import { SplitWorkbench } from '../../split';
import { DuduLogo } from '../../ui';
import { BoardTokenPulsePill, BoardTokenShelf } from '../BoardTokenShelf';
import { BoardView } from '../BoardView';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function TabOpener() {
  const { openThreadInPanel, openDocInPanel } = useApp();
  return (
    <div>
      <button
        type="button"
        data-testid="test-open-t12"
        onClick={() => openThreadInPanel('t-12', { title: '#12 Implement Skyline header' })}
      >
        t12
      </button>
      <button
        type="button"
        data-testid="test-open-d12"
        onClick={() => openThreadInPanel('t-12', { title: '#12 Diff', openDiff: true })}
      >
        d12
      </button>
      <button
        type="button"
        data-testid="test-open-doc"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/architecture.md',
            title: 'docs/architecture.md',
            payload: { root: 'docs', path: 'architecture.md' },
          })
        }
      >
        doc
      </button>
    </div>
  );
}

const SAMPLE_TOKENS: TokenAnalyticsPayload = {
  version: 1,
  scan_ms: 14,
  projects: {
    __all__: {
      project: 'All Projects',
      pm_name: '__all__',
      ranges: {
        today: {
          range: 'today',
          bucket_mode: 'hour',
          kpi: {
            total_tokens: 12_400_000,
            input_tokens: 740_000,
            output_tokens: 350_000,
            cache_read_tokens: 11_310_000,
            cache_write_tokens: 0,
            prompt_tokens: 12_050_000,
            requests: 248,
            errors: 0,
            tasks: 3,
            sessions: 5,
            cost_usd: 18.42,
            cache_savings_usd: 46.8,
            cache_hit_rate: 0.912,
          },
          pm: {
            total_tokens: 2_100_000,
            input_tokens: 120_000,
            output_tokens: 80_000,
            cache_read_tokens: 1_900_000,
            cache_write_tokens: 0,
            prompt_tokens: 2_020_000,
            requests: 42,
            errors: 0,
            sessions: 1,
            cost_usd: 3.12,
            cache_savings_usd: 9.4,
            cache_hit_rate: 0.94,
            share: 0.17,
          },
          buckets: [
            {
              key: '10',
              label: '10:00',
              total_tokens: 4_200_000,
              cost_usd: 6.2,
              requests: 80,
              by_agent_tokens: { claude: 3_000_000, codex: 1_200_000 },
              by_agent_cost: { claude: 4.5, codex: 1.7 },
              by_agent_requests: { claude: 55, codex: 25 },
            },
            {
              key: '11',
              label: '11:00',
              total_tokens: 8_200_000,
              cost_usd: 12.22,
              requests: 168,
              by_agent_tokens: { claude: 5_200_000, agy: 3_000_000 },
              by_agent_cost: { claude: 8.0, agy: 4.22 },
              by_agent_requests: { claude: 110, agy: 58 },
            },
          ],
          by_model: [
            {
              model: 'claude-opus-4-5',
              agent: 'claude',
              requests: 165,
              total_tokens: 8_200_000,
              input_tokens: 500_000,
              output_tokens: 200_000,
              cache_read_tokens: 7_500_000,
              cache_write_tokens: 0,
              cache_write_available: false,
              cache_hit_rate: 0.937,
              cost_usd: 12.5,
            },
          ],
          by_task: [
            {
              id: 't-12',
              number: 12,
              title: 'Auth token rotation',
              pm: 'pm-orbit',
              requests: 90,
              total_tokens: 4_800_000,
              cost_usd: 7.4,
              share: 0.38,
            },
          ],
          by_agent: [
            {
              agent: 'claude',
              label: 'Claude Code',
              requests: 165,
              sessions: 3,
              tasks: 2,
              total_tokens: 8_200_000,
              input_tokens: 500_000,
              output_tokens: 200_000,
              cache_read_tokens: 7_500_000,
              cache_write_tokens: 0,
              cache_write_available: false,
              cache_hit_rate: 0.937,
              cost_usd: 12.5,
            },
          ],
        },
      },
    },
  },
};

function makeGatewayStatus(nowIso: string, oldIso: string): GatewayStatusPayload {
  return {
    running: true,
    enabled: true,
    bindHost: '0.0.0.0',
    port: 7341,
    listenUrls: ['http://100.64.20.83:7341'],
    publicOrigin: null,
    hostName: 'mac-studio',
    interfaces: [{ name: 'utun4', ip: '100.64.20.83', kind: 'tailscale' }],
    activePairCode: null,
    devices: [
      { id: 'ios-1', name: 'iPhone 16 Pro', pairedAt: oldIso, lastSeenAt: nowIso },
      { id: 'ios-2', name: 'iPad mini', pairedAt: oldIso, lastSeenAt: oldIso },
    ],
    pushConfig: {
      enabled: false,
      quietWhenFocusedSecs: 30,
      notifyBlocked: true,
      notifyPmDialog: true,
      notifyPmReply: false,
      channel: 'bark',
      barkUrl: null,
      ntfyUrl: null,
      ntfyTopic: null,
      webhookUrl: null,
    },
  };
}

describe('Desktop UI Redesign v2', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    if (typeof window !== 'undefined' && window.localStorage && typeof window.localStorage.clear === 'function') {
      window.localStorage.clear();
    }
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (container) {
      container.remove();
      container = null;
    }
  });

  function mockBaseBridge(nowIso: string, oldIso: string) {
    let pmCalls = 0;
    const baseState = {
      home: '/tmp/dudu-test',
      lang: 'en' as const,
      pms: [
        { name: 'pm-orbit', project: 'orbit', slug: 'orbit', repo: '/tmp/orbit', status: 'working' },
        {
          name: 'mac-mini/pm-edge',
          project: 'edge',
          slug: 'edge',
          machine: 'mac-mini',
          repo: '/tmp/edge',
          status: 'idle',
        },
      ],
      tasks: [
        {
          id: 't-12',
          number: 12,
          pm: 'pm-orbit',
          title: 'Implement Skyline header',
          status: 'in_progress',
          updated: '2026-11-29 12:00:00',
        },
      ],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
      pmCalls += 1;
      if (pmCalls <= 2) return Promise.resolve(baseState);
      return new Promise((resolve) => setTimeout(() => resolve(baseState), 10_000));
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: 'mac-mini',
          target: 'mac-mini',
          id: 'm-1',
          host: '100.64.20.12',
          version: '0.4.2',
          state: 'connected',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      root: 'docs',
      path: 'architecture.md',
      text: '# Architecture\n\nMonochrome tokens.',
      size: 32,
      version: 'v1',
    });
    vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockResolvedValue({ payload: SAMPLE_TOKENS, degraded_machines: [] });
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(makeGatewayStatus(nowIso, oldIso));
  }

  it('renders official DuduLogo SVG and SplitWorkbench Skyline header with max-2 compact tabs + overflow menu', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    mockBaseBridge(nowIso, oldIso);

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <DuduLogo size={20} />
          <TabOpener />
          <SplitWorkbench viewWidth={1440} />
        </AppProvider>,
      );
    });

    const logo = container.querySelector('[data-testid="dudu-logo"]');
    expect(logo).toBeTruthy();
    expect(logo?.querySelectorAll('path').length).toBe(2);
    expect(logo?.querySelectorAll('circle').length).toBe(2);

    // Open 3 tabs to verify max 2 compact visible tabs + overflow +N trigger
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="test-open-t12"]')?.click();
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="test-open-d12"]')?.click();
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="test-open-doc"]')?.click();
    });

    const skyline = container.querySelector('[data-testid="split-skyline-header"]');
    expect(skyline).toBeTruthy();
    expect(skyline?.textContent).toContain('Threads');
    // Library & Memory are hidden by default until enabled in Preferences
    expect(skyline?.textContent).not.toContain('Library');
    expect(skyline?.textContent).not.toContain('Memory');
    expect(container.querySelector('[data-testid="split-new-tab-btn"]')).toBeTruthy();
    expect(skyline?.textContent).toContain('± #12');
    expect(skyline?.textContent).toContain('architecture.md');
    const overflowBtn = container.querySelector('[data-testid="split-tab-overflow-btn"]');
    expect(overflowBtn).toBeTruthy();
    expect(overflowBtn?.textContent).toContain('+1');

    act(() => root.unmount());
  });

  it('renders Sidebar Machines & Daemon rows, MachinesModal, and GatewaySettingsModal Connected Clients status', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    const nowIso = new Date(now - 30_000).toISOString();
    const oldIso = new Date(now - 4 * 24 * 3600 * 1000).toISOString();
    mockBaseBridge(nowIso, oldIso);

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <Sidebar />
          <MachinesModal />
          <GatewaySettingsModal open={true} onClose={() => undefined} />
        </AppProvider>,
      );
    });

    const machinesBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-machines-btn"]');
    const daemonBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-daemon-btn"]');
    expect(machinesBtn).toBeTruthy();
    expect(machinesBtn?.textContent).toContain('2/2');
    expect(daemonBtn).toBeTruthy();
    expect(daemonBtn?.textContent).toContain(':7341 · 1/2');

    // Open MachinesModal via sidebar button
    await act(async () => {
      machinesBtn?.click();
    });
    expect(container.querySelector('[data-testid="machines-modal"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="machines-local-card"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="machine-row-mac-mini"]')?.textContent).toContain('Connected');

    // Verify GatewaySettingsModal summary and client Online / Offline pills
    const summaryStrip = container.querySelector('[data-testid="gateway-daemon-summary"]');
    expect(summaryStrip?.textContent).toContain('Daemon Running');
    expect(summaryStrip?.textContent).toContain('1/2 clients online');
    const client1 = container.querySelector('[data-testid="gateway-client-row-ios-1"]');
    const client2 = container.querySelector('[data-testid="gateway-client-row-ios-2"]');
    expect(client1?.textContent).toContain('Online');
    expect(client2?.textContent).toContain('Offline');

    act(() => root.unmount());
  });

  it('renders BoardView with Flow <-> Status Board switcher and displays interactive BoardTokenShelf', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 86_400_000).toISOString();
    mockBaseBridge(nowIso, oldIso);
    if (typeof window !== 'undefined' && window.localStorage && typeof window.localStorage.setItem === 'function') {
      window.localStorage.setItem('pm-dash.tokens.expanded', '1');
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const onSelectThread = vi.fn();

    await act(async () => {
      root.render(
        <AppProvider>
          <BoardView />
          <div data-testid="standalone-token-shelf">
            <BoardTokenShelf
              lang="en"
              tokenData={SAMPLE_TOKENS}
              scope="__all__"
              pms={[]}
              expanded={true}
              onToggleExpanded={() => undefined}
              onSelectThread={onSelectThread}
            />
          </div>
        </AppProvider>,
      );
    });

    // Dual-view switcher replaces legacy Project List toggle
    expect(container.textContent).not.toContain('Project List');
    expect(container.querySelector('[data-testid="board-view-tab-flow"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-view-tab-kanban"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-flow-view"]')).toBeTruthy();

    // Token pulse pill and expanded shelf controls + KPIs
    expect(container.querySelector('[data-testid="board-token-pulse-btn"]')).toBeTruthy();
    // BoardView renders its own shelf too (expanded via the stored preference), so
    // scope the shelf assertions to the standalone one that carries SAMPLE_TOKENS.
    const shelf = container.querySelector<HTMLElement>('[data-testid="standalone-token-shelf"]')!;
    expect(shelf.querySelector('[data-testid="token-kpi-total"]')?.textContent).toContain('12.4M');
    expect(shelf.querySelector('[data-testid="token-kpi-cost"]')?.textContent).toContain('$18.42');
    expect(shelf.querySelector('[data-testid="token-kpi-cache"]')?.textContent).toContain('91.2%');
    expect(shelf.querySelector('[data-testid="token-bar-chart"]')).toBeTruthy();

    // Thread click-through in breakdown list
    const rowBtn = shelf.querySelector<HTMLButtonElement>(
      '[data-testid="token-breakdown-list"] button',
    );
    expect(rowBtn).toBeTruthy();
    await act(async () => {
      rowBtn?.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith('pm-orbit', 't-12');

    act(() => root.unmount());
  });

  it('removes >_ Terminal button from ProjectHeader while preserving Search, Bell, Board, and Advisor triggers', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 86_400_000).toISOString();
    mockBaseBridge(nowIso, oldIso);
    const openTermSpy = vi.spyOn(tauriBridge, 'openExternalTerminal').mockResolvedValue();

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const pm = {
      name: 'pm-orbit',
      project: 'orbit',
      slug: 'orbit',
      repo: '/tmp/orbit',
      status: 'working',
    };

    await act(async () => {
      root.render(
        <AppProvider>
          <ProjectHeader
            pm={pm}
            pmTerm={{
              address: 't1k6',
              state: 'live',
              cwd: '/tmp/orbit',
              argv: ['claude'],
              created_ms: 1,
              labels: { pm: 'orbit' },
            }}
            liveStatus="working"
            isTurnWorking={false}
            bellBadgeCount={2}
            onBellClick={() => undefined}
            projectSlug="orbit"
          />
        </AppProvider>,
      );
    });

    const header = container.querySelector('[data-testid="project-skyline-header"]');
    expect(header).toBeTruthy();

    // Legitimate controls remain
    expect(header?.querySelector('[data-testid="pm-meta-trigger"]')).toBeTruthy();
    expect(header?.querySelector('[data-testid="header-board-btn"]')).toBeTruthy();
    expect(header?.querySelector('[data-testid="bell-badge"]')?.textContent).toBe('2');

    // No Terminal / hc attach button anywhere in ProjectHeader
    const buttons = Array.from(header?.querySelectorAll('button') ?? []);
    const terminalButtons = buttons.filter(
      (b) =>
        /终端|open.*pm.*terminal|hc attach/i.test(b.getAttribute('title') || '') ||
        /终端|open.*pm.*terminal/i.test(b.getAttribute('aria-label') || ''),
    );
    expect(terminalButtons).toHaveLength(0);
    expect(openTermSpy).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('renders Board v2 Flow topology, 6-dimension shared filters, Linear 6-column Kanban, and drag safety guardrails', async () => {
    const store = new Map<string, string>();
    const memStorage: Storage = {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
      key(i: number) {
        return [...store.keys()][i] ?? null;
      },
      removeItem(k: string) {
        store.delete(k);
      },
      setItem(k: string, v: string) {
        store.set(k, String(v));
      },
    };
    const origWinStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const origGlobalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(window, 'localStorage', { value: memStorage, writable: true, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: memStorage, writable: true, configurable: true });

    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 86_400_000).toISOString();
    mockBaseBridge(nowIso, oldIso);

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: 'ok',
      stderr: '',
    });

    // Synthetic multi-host state with all 6 status buckets + live working terminal
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synth-home',
      lang: 'en',
      pms: [
        {
          name: 'pm-alpha',
          project: 'alpha',
          slug: 'alpha',
          display_name: 'Alpha Core',
          repo: '/tmp/synth-repos/alpha',
          status: 'working',
          kind: 'claude',
          model: 'claude-opus-4-6',
        },
      ],
      tasks: [
        {
          id: 't-101',
          number: 101,
          pm: 'pm-alpha',
          title: 'Restore topology flow wires',
          status: 'in_progress',
          branch: 'feat/flow-wires',
          worker: { kind: 'claude', model: 'claude-opus-4-6' },
          steps: [
            { text: 'Build filter engine', done: true },
            { text: 'Render SVG bezier paths', status: 'doing' },
          ],
          updated: '2026-12-07 09:00:00',
        },
        {
          id: 't-102',
          number: 102,
          pm: 'pm-alpha',
          title: 'Choose board default layout',
          status: 'blocked',
          answered: false,
          options: ['Flow default', 'Kanban default'],
          worker: { kind: 'agy', model: 'gemini-neon' },
          updated: '2026-12-07 08:30:00',
        },
        {
          id: 't-103',
          number: 103,
          pm: 'pm-alpha',
          title: 'Proposed backlog cleanup',
          status: 'proposed',
          updated: '2026-12-07 07:00:00',
        },
        {
          id: 't-104',
          number: 104,
          pm: 'pm-alpha',
          title: 'Shipped token cache isolation',
          status: 'merged',
          commit: 'abc1234',
          updated: '2026-12-06 11:00:00',
        },
      ],
      events: [],
    });

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      'worker-box': {
        home: '/tmp/remote-home',
        lang: 'en',
        pms: [
          {
            name: 'pm-beta',
            project: 'beta',
            slug: 'beta',
            display_name: 'Beta Edge',
            repo: '/tmp/remote-repos/beta',
            status: 'idle',
            kind: 'codex',
            model: 'gpt-5-codex',
          },
        ],
        tasks: [
          {
            id: 't-201',
            number: 201,
            pm: 'pm-beta',
            title: 'Paused edge task',
            status: 'paused',
            branch: 'feat/edge-pause',
            worker: { kind: 'codex', model: 'gpt-5-codex' },
            updated: '2026-12-07 06:00:00',
          },
          {
            id: 't-202',
            number: 202,
            pm: 'pm-beta',
            title: 'Review scheduler patch',
            status: 'review',
            branch: 'fix/sched',
            worker: { kind: 'codex', model: 'gpt-5-codex' },
            updated: '2026-12-07 08:00:00',
          },
        ],
        events: [],
      },
    });

    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't-live-101',
          state: 'live',
          cwd: '/tmp/synth-repos/alpha',
          argv: ['claude'],
          created_ms: 1,
          labels: { task: 't-101' },
          status: { state: 'working', app: 'claude' },
        },
      ],
      machines: [],
    });

    let switchToZh: (() => void) | null = null;
    function LangBoardHarness() {
      const { setLang } = useApp();
      switchToZh = () => setLang('zh');
      return <BoardView />;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <LangBoardHarness />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      switchToZh?.();
    });

    // 1. Flow topology view renders Hub, PM nodes, SVG Bezier wires, and live flow overlay
    expect(container.querySelector('[data-testid="board-flow-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-flow-hub"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-pm-node-pm-alpha"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-pm-node-worker-box/pm-beta"]')).toBeTruthy();
    expect(container.querySelectorAll('path.wire-path').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('path.wire-path-live').length).toBeGreaterThan(0);

    // Ended fold starts collapsed and expands on click
    const endedToggle = container.querySelector<HTMLElement>('[data-testid="board-ended-toggle-pm-alpha"]');
    expect(endedToggle).toBeTruthy();
    expect(container.querySelector('[data-testid="board-task-row-t-104"]')).toBeNull();
    await act(async () => {
      endedToggle?.click();
    });
    expect(container.querySelector('[data-testid="board-task-row-t-104"]')).toBeTruthy();

    // 2. Shared 6-dimension filter bar: host + keyword combination + match count + clear
    const hostBtn = container.querySelector<HTMLButtonElement>('[data-testid="board-filter-host-btn"]');
    expect(hostBtn).toBeTruthy();
    await act(async () => {
      hostBtn?.click();
    });
    const remoteHostOpt = container.querySelector<HTMLButtonElement>('[data-testid="board-filter-host-opt-worker-box"]');
    expect(remoteHostOpt).toBeTruthy();
    await act(async () => {
      remoteHostOpt?.click();
    });
    expect(container.querySelector('[data-testid="board-pm-node-worker-box/pm-beta"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-pm-node-pm-alpha"]')).toBeNull();
    expect(container.querySelector('[data-testid="board-filter-match-count"]')?.textContent).toContain('2 / 6');

    // Clear filters restores all hosts
    const clearBtn = container.querySelector<HTMLButtonElement>('[data-testid="board-filter-clear-btn"]');
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn?.click();
    });
    expect(container.querySelector('[data-testid="board-pm-node-pm-alpha"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-pm-node-worker-box/pm-beta"]')).toBeTruthy();

    // 3. Switch to Linear Status Board view & verify localStorage persistence
    const kanbanTab = container.querySelector<HTMLButtonElement>('[data-testid="board-view-tab-kanban"]');
    expect(kanbanTab).toBeTruthy();
    await act(async () => {
      kanbanTab?.click();
    });
    expect(window.localStorage.getItem('dudu.boardViewMode')).toBe('kanban');
    expect(container.querySelector('[data-testid="board-kanban-view"]')).toBeTruthy();

    // Verify all 6 Linear columns exist and bucket tasks accurately
    for (const col of ['proposed', 'in_progress', 'review', 'blocked', 'paused', 'done']) {
      expect(container.querySelector(`[data-testid="kanban-col-${col}"]`)).toBeTruthy();
    }
    expect(
      container.querySelector('[data-testid="kanban-col-in_progress"] [data-testid="board-task-row-t-101"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="kanban-col-blocked"] [data-testid="board-task-row-t-102"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="kanban-col-review"] [data-testid="board-task-row-worker-box/t-202"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="kanban-col-done"] [data-testid="board-task-row-t-104"]'),
    ).toBeTruthy();

    // 4. Safety guardrail A: Moving active card into Done ONLY executes `--status done --keep`, NEVER `merged`
    const statusBtn101 = container.querySelector<HTMLButtonElement>('[data-testid="kanban-card-status-btn-t-101"]');
    await act(async () => {
      statusBtn101?.click();
    });
    const moveToDone = container.querySelector<HTMLButtonElement>('[data-testid="kanban-move-t-101-to-done"]');
    expect(moveToDone).toBeTruthy();
    await act(async () => {
      moveToDone?.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['update', 't-101', '--status', 'done', '--keep'],
      null,
      '/tmp/synth-repos/alpha',
    );
    expect(pmExecSpy.mock.calls.some((call) => JSON.stringify(call).includes('merged'))).toBe(false);

    // 5. Safety guardrail B: Moving card to Blocked requires reason modal (`--note`)
    const statusBtn103 = container.querySelector<HTMLButtonElement>('[data-testid="kanban-card-status-btn-t-103"]');
    await act(async () => {
      statusBtn103?.click();
    });
    const moveToBlocked = container.querySelector<HTMLButtonElement>('[data-testid="kanban-move-t-103-to-blocked"]');
    await act(async () => {
      moveToBlocked?.click();
    });
    expect(container.querySelector('[data-testid="kanban-blocked-modal"]')).toBeTruthy();
    const noteInput = container.querySelector<HTMLInputElement>('[data-testid="kanban-blocked-note-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        noteInput,
        'Waiting on design signoff',
      );
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirmBlockedBtn = container.querySelector<HTMLButtonElement>('[data-testid="kanban-blocked-confirm-btn"]');
    await act(async () => {
      confirmBlockedBtn?.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['update', 't-103', '--status', 'blocked', '--note', 'Waiting on design signoff'],
      null,
      '/tmp/synth-repos/alpha',
    );

    // 6. Safety guardrail C: Moving a merged card out of Done triggers reopen confirmation modal
    const statusBtn104 = container.querySelector<HTMLButtonElement>('[data-testid="kanban-card-status-btn-t-104"]');
    await act(async () => {
      statusBtn104?.click();
    });
    const move104ToProgress = container.querySelector<HTMLButtonElement>('[data-testid="kanban-move-t-104-to-in_progress"]');
    await act(async () => {
      move104ToProgress?.click();
    });
    expect(container.querySelector('[data-testid="kanban-reopen-modal"]')).toBeTruthy();
    const confirmReopenBtn = container.querySelector<HTMLButtonElement>('[data-testid="kanban-reopen-confirm-btn"]');
    await act(async () => {
      confirmReopenBtn?.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['update', 't-104', '--status', 'in_progress'],
      null,
      '/tmp/synth-repos/alpha',
    );

    // 6b. Pointer Events drag-and-drop from Review to Done strictly emits `--status done --keep`, NEVER `merged`
    const reviewCard = container.querySelector<HTMLElement>(
      '[data-testid="board-task-row-worker-box/t-202"]',
    )!;
    const doneColEl = container.querySelector<HTMLElement>('[data-testid="kanban-col-done"]')!;
    vi.spyOn(doneColEl, 'getBoundingClientRect').mockReturnValue({
      left: 600,
      top: 100,
      right: 880,
      bottom: 600,
      width: 280,
      height: 500,
      x: 600,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    const PE = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    await act(async () => {
      reviewCard.dispatchEvent(new PE('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
    });
    await act(async () => {
      window.dispatchEvent(new PE('pointermove', { bubbles: true, clientX: 700, clientY: 260 }));
    });
    expect(container.querySelector('[data-testid="kanban-drag-ghost"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new PE('pointerup', { bubbles: true, clientX: 700, clientY: 260 }));
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['update', 't-202', '--status', 'done', '--keep'],
      'worker-box',
      '/tmp/remote-repos/beta',
    );
    expect(pmExecSpy.mock.calls.some((call) => JSON.stringify(call).includes('merged'))).toBe(false);

    // 7. Column collapse persists and switches back to Flow view via keyboard `1`
    const collapsePausedBtn = container.querySelector<HTMLButtonElement>('[data-testid="kanban-col-toggle-paused"]');
    await act(async () => {
      collapsePausedBtn?.click();
    });
    expect(container.querySelector('[data-testid="kanban-col-paused"]')?.getAttribute('data-collapsed')).toBe('true');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="board-flow-view"]')).toBeTruthy();
    expect(window.localStorage.getItem('dudu.boardViewMode')).toBe('flow');

    act(() => root.unmount());
    if (origWinStorage) Object.defineProperty(window, 'localStorage', origWinStorage);
    if (origGlobalStorage) Object.defineProperty(globalThis, 'localStorage', origGlobalStorage);
  });

  it('uses >= 78px collapsed sidebar width on macOS so traffic lights are never bisected, and 52px on Windows', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 86_400_000).toISOString();
    mockBaseBridge(nowIso, oldIso);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user',
      ledgerHome: '/Users/user/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.4.2',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });

    let toggleRef: (() => void) | null = null;
    function SidebarCollapseHarness() {
      const { toggleSidebar } = useApp();
      toggleRef = toggleSidebar;
      return <Sidebar />;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <SidebarCollapseHarness />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      toggleRef?.();
    });

    const macRail = container.querySelector<HTMLElement>('[data-testid="sidebar-collapsed-rail"]');
    expect(macRail).toBeTruthy();
    expect(Number(macRail?.dataset.collapsedWidth)).toBeGreaterThanOrEqual(78);
    expect(macRail?.style.width).toBe('82px');

    act(() => root.unmount());
    // The Mac render persisted the collapsed sidebar; start the Windows render
    // from the default (expanded) state so the toggle below collapses it.
    window.localStorage?.clear?.();

    // Windows keeps compact 52px rail
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'windows',
      homeDir: 'C:\\Users\\user',
      ledgerHome: 'C:\\Users\\user\\.dudu',
      hcAvailable: true,
      hcPath: 'hc.exe',
      hcVersion: '0.4.2',
      pythonPath: 'python.exe',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    const rootWin = createRoot(container);
    await act(async () => {
      rootWin.render(
        <AppProvider>
          <SidebarCollapseHarness />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      toggleRef?.();
    });

    const winRail = container.querySelector<HTMLElement>('[data-testid="sidebar-collapsed-rail"]');
    expect(winRail).toBeTruthy();
    expect(winRail?.style.width).toBe('52px');

    act(() => rootWin.unmount());
  });

  it('isolates BoardView token cache across host switches A -> B -> A without cross-host bleed', async () => {
    const nowIso = new Date().toISOString();
    mockBaseBridge(nowIso, nowIso);
    let host = 'A';
    const hostListeners = new Set<(id: string, epoch: number) => void>();
    vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => host);
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation((cb) => {
      hostListeners.add(cb);
      return () => {
        hostListeners.delete(cb);
      };
    });
    const calls: string[] = [];
    vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockImplementation(async () => {
      calls.push(host);
      const payload = structuredClone(SAMPLE_TOKENS);
      payload.projects!.__all__!.ranges.today!.kpi.total_tokens =
        host === 'A' ? 1_111_000 : 9_999_000;
      payload.projects!.__all__!.ranges.today!.kpi.weighted_tokens =
        host === 'A' ? 1_111_000 : 9_999_000;
      payload.projects!.__all__!.ranges.today!.kpi.estimated_cost_usd =
        host === 'A' ? 2.22 : 19.99;
      return { payload, degraded_machines: [] };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <BoardView />
          </AppProvider>,
        );
      });
      const readPill = () =>
        container!.querySelector('[data-testid="board-token-pulse-btn"]')?.textContent?.match(
          /[\d.]+M/,
        )?.[0];

      const hostAText = readPill();
      expect(hostAText).toBe('1.1M');

      await act(async () => {
        host = 'B';
        for (const cb of hostListeners) cb('B', 1);
      });
      const hostBText = readPill();
      expect(hostBText).toBe('10.0M');

      await act(async () => {
        host = 'A';
        for (const cb of hostListeners) cb('A', 2);
      });
      const backToAText = readPill();
      expect(backToAText).toBe('1.1M');
      // Host A's cached result was restored cleanly within TTL without refetching or leaking Host B
      expect(calls).toEqual(['A', 'B']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('deduplicates slow in-flight /tokens requests while BoardView Token shelf is open during ledger_changed bursts', async () => {
    const nowIso = new Date().toISOString();
    mockBaseBridge(nowIso, nowIso);
    let onLedger!: Parameters<typeof tauriBridge.onLedgerChanged>[0];
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      onLedger = cb;
      return () => {};
    });
    const tokensSpy = vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ payload: SAMPLE_TOKENS, degraded_machines: [] }), 2_000),
        ),
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <BoardView />
          </AppProvider>,
        );
      });
      const pulseBtn = container.querySelector<HTMLButtonElement>('[data-testid="board-token-pulse-btn"]')!;
      if (!container.querySelector('[data-testid="board-token-shelf-body"]')) {
        await act(async () => pulseBtn.click());
      }
      expect(container.querySelector('[data-testid="board-token-shelf-body"]')).toBeTruthy();

      const beforeBurst = tokensSpy.mock.calls.length;
      expect(beforeBurst).toBe(1);

      // Simulate 10 ledger_changed events arriving every 735ms while the initial 2s request is slow/resolving
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(735);
          onLedger({ kind: 'projects', paths: [`/tmp/projects/sample-${i}.json`] });
        });
      }
      expect(tokensSpy.mock.calls.length).toBe(beforeBurst);

      // After 5-minute TTL expires, another burst of 10 rapid ledger_changed ticks coalesces into 1 single refresh
      await act(async () => {
        await vi.advanceTimersByTimeAsync(305_000);
        for (let i = 0; i < 10; i += 1) {
          onLedger({ kind: 'projects', paths: [`/tmp/projects/post-ttl-${i}.json`] });
        }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
      });
      expect(tokensSpy.mock.calls.length).toBe(beforeBurst + 1);
    } finally {
      act(() => root.unmount());
    }
  });

  it('highlights estimated cost & weighted effective tokens on desktop pulse pill and shelf (zh/en, 97% cache_read, legacy fallback)', async () => {
    const WEIGHTED_TOKENS: TokenAnalyticsPayload = {
      version: 1,
      scan_ms: 9,
      projects: {
        __all__: {
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 20_000_000,
                weighted_tokens: 2_600_000,
                input_tokens: 400_000,
                output_tokens: 200_000,
                cache_read_tokens: 19_400_000,
                cache_write_tokens: 0,
                prompt_tokens: 19_800_000,
                requests: 120,
                errors: 0,
                tasks: 2,
                sessions: 4,
                cost_usd: 12.6,
                estimated_cost_usd: 12.6,
                cache_savings_usd: 87.3,
                cache_hit_rate: 0.9798,
              },
              buckets: [
                {
                  key: '14:00',
                  label: '14:00',
                  total_tokens: 20_000_000,
                  weighted_tokens: 2_600_000,
                  cost_usd: 12.6,
                  estimated_cost_usd: 12.6,
                  requests: 120,
                  by_agent_tokens: { claude: 20_000_000 },
                  by_agent_cost: { claude: 12.6 },
                  by_agent_requests: { claude: 120 },
                },
              ],
              by_model: [
                {
                  model: 'claude-opus-4-6',
                  agent: 'claude',
                  requests: 120,
                  total_tokens: 20_000_000,
                  weighted_tokens: 2_600_000,
                  input_tokens: 400_000,
                  output_tokens: 200_000,
                  cache_read_tokens: 19_400_000,
                  cache_write_tokens: 0,
                  cache_hit_rate: 0.98,
                  cost_usd: 12.6,
                  estimated_cost_usd: 12.6,
                },
              ],
              by_task: [
                {
                  id: 't-weighted',
                  number: 42,
                  title: 'Weighted cost refactor',
                  pm: 'pm-dudu',
                  requests: 120,
                  total_tokens: 20_000_000,
                  weighted_tokens: 2_600_000,
                  input_tokens: 400_000,
                  output_tokens: 200_000,
                  cache_read_tokens: 19_400_000,
                  cache_write_tokens: 0,
                  cost_usd: 12.6,
                  estimated_cost_usd: 12.6,
                  share: 1,
                },
              ],
              by_agent: [],
            },
          },
        },
      },
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // Chinese mode with explicit backend weighted_tokens & estimated_cost_usd
      await act(async () => {
        root.render(
          <div>
            <BoardTokenPulsePill
              lang="zh"
              tokenData={WEIGHTED_TOKENS}
              scope="__all__"
              pms={[]}
              expanded={true}
              onToggle={() => undefined}
            />
            <BoardTokenShelf
              lang="zh"
              tokenData={WEIGHTED_TOKENS}
              scope="__all__"
              pms={[]}
              expanded={true}
              onToggleExpanded={() => undefined}
            />
          </div>,
        );
      });

      const pulseZh = container.querySelector('[data-testid="board-token-pulse-btn"]')!;
      expect(pulseZh.textContent).toContain('$12.60');
      expect(pulseZh.textContent).toContain('2.6M 有效');
      expect(pulseZh.textContent).not.toContain('20.0M');
      expect(container.querySelector('[data-testid="token-kpi-cost"]')?.textContent).toContain('$12.60');
      expect(container.querySelector('[data-testid="token-kpi-weighted-value"]')?.textContent).toBe('2.6M');
      const rawSubZh = container.querySelector('[data-testid="token-kpi-raw-breakdown"]')?.textContent ?? '';
      expect(rawSubZh).toContain('原始 20.0M');
      expect(rawSubZh).toContain('未缓存 400.0K');
      expect(rawSubZh).toContain('读缓 19.4M');
      expect(rawSubZh).toContain('输出 200.0K');
      expect(container.textContent).not.toContain('芯片');

      // English mode
      await act(async () => {
        root.render(
          <div>
            <BoardTokenPulsePill
              lang="en"
              tokenData={WEIGHTED_TOKENS}
              scope="__all__"
              pms={[]}
              expanded={true}
              onToggle={() => undefined}
            />
            <BoardTokenShelf
              lang="en"
              tokenData={WEIGHTED_TOKENS}
              scope="__all__"
              pms={[]}
              expanded={true}
              onToggleExpanded={() => undefined}
            />
          </div>,
        );
      });

      const pulseEn = container.querySelector('[data-testid="board-token-pulse-btn"]')!;
      expect(pulseEn.textContent).toContain('$12.60');
      expect(pulseEn.textContent).toContain('2.6M eff');
      const rawSubEn = container.querySelector('[data-testid="token-kpi-raw-breakdown"]')?.textContent ?? '';
      expect(rawSubEn).toContain('Raw 20.0M');
      expect(rawSubEn).toContain('Uncached 400.0K');
      expect(rawSubEn).toContain('Cache Rd 19.4M');
      expect(rawSubEn).toContain('Out 200.0K');

      // Legacy backend payload (omitting weighted_tokens & estimated_cost_usd) degrades cleanly
      await act(async () => {
        root.render(
          <BoardTokenShelf
            lang="zh"
            tokenData={SAMPLE_TOKENS}
            scope="__all__"
            pms={[]}
            expanded={true}
            onToggleExpanded={() => undefined}
          />,
        );
      });
      expect(container.querySelector('[data-testid="token-kpi-cost"]')?.textContent).toContain('$18.42');
      // SAMPLE_TOKENS: input 740k*1 + output 350k*5 + cache_read 11.31M*0.1 = 3.621M -> 3.6M
      expect(container.querySelector('[data-testid="token-kpi-weighted-value"]')?.textContent).toBe('3.6M');
      expect(container.querySelector('[data-testid="token-kpi-raw-breakdown"]')?.textContent).toContain('原始 12.4M');
      expect(container.textContent).not.toContain('NaN');
    } finally {
      act(() => root.unmount());
    }
  });
});
