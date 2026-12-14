// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, LedgerEvent, PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import { clearDraft } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  MobileShell,
  resetMobileHostAdapterStore,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function term(address: string, extra: Partial<HcTerminal> = {}): HcTerminal {
  return { address, labels: {}, argv: ['claude'], cwd: '/tmp/orbit', state: 'live', created_ms: 1, ...extra };
}

function createPm(): PmRecord {
  return {
    name: 'pm-orbit',
    slug: 'orbit',
    project: 'orbit',
    repo: '/tmp/orbit',
    pane: 'hc:t4',
    terminal: 't4',
    status: 'idle',
    kind: 'claude',
    waiting: 0,
    helpers: [
      { name: 'researcher', terminal: 'hc:t70', status: 'running', started: '2026-12-12 09:00:00' },
    ],
  };
}

function createTasks(): TaskRecord[] {
  return [
    // PM-run proposal: recorded on the PM's own pane, must not hijack the PM chip
    { id: 'proposal', number: 879, pm: 'pm-orbit', title: 'PM proposal', status: 'proposed', pane: 'hc:t4' },
  ];
}

function createEvents(): LedgerEvent[] {
  return [
    { at: '2026-12-12 09:00:00', type: 'user', text: 'Who is checking the logs?', msg_id: 'u-1' },
    {
      at: '2026-12-12 09:01:00',
      type: 'pm',
      by: 'hc:t4',
      text: 'Helper hc:t70 is checking the logs; I am hc:t4.',
    },
  ];
}

describe('Mobile conversation terminal id chips', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const extBridge = tauriBridge as unknown as Record<string, unknown>;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearDraft('pm:pm-orbit');
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    delete extBridge.listRemoteHosts;
    delete extBridge.getActiveHostId;
    delete extBridge.getConnectionStatus;
    localStorage.clear();
  });

  it('opens the helper detail sheet when a helper terminal chip is tapped, and labels the PM terminal as the PM', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'host-1', name: 'Demo host', url: 'https://demo.invalid:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'host-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createPm()],
      tasks: createTasks(),
      events: createEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        term('t4', { labels: { pm: 'pm-orbit' } }),
        term('t70', { labels: { helper: 'researcher', 'helper.of': 'pm-orbit' }, parent: 't4' }),
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') return { events: createEvents(), from: 0, offset: 256, earlier: false };
      return { files: [] };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('dudu:deep-link', { detail: 'dudu://open?project=orbit' }));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    const pmChip = container.querySelector<HTMLElement>('[data-terminal-ref="hc:t4"]');
    expect(pmChip?.dataset.terminalKind).toBe('pm');
    expect(pmChip?.textContent).toBe('orbit · PM');

    const helperChip = container.querySelector<HTMLButtonElement>('[data-terminal-ref="hc:t70"]');
    expect(helperChip?.dataset.terminalKind).toBe('helper');
    expect(helperChip?.textContent).toBe('researcher');
    expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeNull();

    await act(async () => {
      helperChip!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeTruthy();
    const detail = container.querySelector('[data-testid="workbench-layer-detail"]');
    expect(detail).toBeTruthy();
    expect(detail?.querySelector('h2')?.textContent).toContain('researcher');
  });
});
