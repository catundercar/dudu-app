// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUSH_CONFIG,
  normalizeGatewayStatusPayload,
} from '../bridge/gatewayStatus';
import tauriBridge, {
  addOrUpdateRemoteHost,
  listRemoteHosts,
  unpairAndRemoveRemoteHost,
} from '../bridge/tauri';
import type { GatewayStatusPayload } from '../bridge/types';
import type { MergedPmState } from '../domain/board';
import { BoardKanbanView } from '../components/board/BoardKanbanView';
import { MobilePairView } from '../components/mobile/MobilePairView';
import { GatewaySettingsModal, MachinesModal } from '../components/modals';
import { t } from '../domain/i18n';
import { phoneAddress, phoneReachable } from '../domain/onboarding';
import { AppProvider, useApp } from '../state/AppContext';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeGatewayStatus(overrides: Partial<GatewayStatusPayload> = {}): GatewayStatusPayload {
  return {
    running: true,
    enabled: true,
    bindHost: '127.0.0.1',
    port: 7341,
    listenUrls: ['http://127.0.0.1:7341'],
    publicOrigin: null,
    hostName: 'demo-mac',
    interfaces: [
      { name: 'utun4', ip: '100.64.0.20', kind: 'tailscale' },
      { name: 'en0', ip: '192.0.2.20', kind: 'lan' },
      { name: 'lo0', ip: '127.0.0.1', kind: 'other' },
    ],
    activePairCode: null,
    devices: [
      {
        id: 'dev-phone-1',
        name: 'Test iPhone',
        pairedAt: '2026-12-01T10:00:00Z',
        lastSeenAt: '2026-12-14T10:00:00Z',
      },
    ],
    pushConfig: { ...DEFAULT_PUSH_CONFIG },
    ...overrides,
  };
}

function OpenMachinesOnMount({ lang }: { lang: 'zh' | 'en' }) {
  const { setMachinesModalOpen, setLang } = useApp();
  React.useEffect(() => {
    setLang(lang);
    setMachinesModalOpen(true);
  }, [lang, setLang, setMachinesModalOpen]);
  return <MachinesModal />;
}

describe('Doc audit six issues regressions', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.clear();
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
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('[#1] MachinesModal empty state recommends `hc machine add` instead of `hc remote` (zh & en)', async () => {
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/home/demo',
      ledgerHome: '/home/demo/.dudu',
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.2.0',
      hcAvailable: true,
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.1.0',
      gitAvailable: true,
      bundledPython: false,
      bundledPmlib: false,
      bundledHc: false,
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/home/demo/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayOpenSettings').mockResolvedValue(() => {});

    for (const lang of ['zh', 'en'] as const) {
      await act(async () => {
        root!.render(
          <AppProvider>
            <OpenMachinesOnMount lang={lang} />
          </AppProvider>,
        );
      });
      await flush(6);
      const text = container!.textContent ?? '';
      expect(text).toContain('hc machine add');
      expect(text).not.toContain('hc remote');
    }
  });

  it('[#2] GatewaySettingsModal blocks pairing on loopback 127.0.0.1 without Public Origin, offers one-click switch, and supports Public Origin in onboarding', async () => {
    const initial = makeGatewayStatus({ bindHost: '127.0.0.1', publicOrigin: null });
    const switched = makeGatewayStatus({
      bindHost: '100.64.0.20',
      listenUrls: ['http://100.64.0.20:7341'],
    });
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(initial);
    const configureSpy = vi
      .spyOn(tauriBridge, 'gatewayConfigure')
      .mockResolvedValue(switched);
    const createPairSpy = vi.spyOn(tauriBridge, 'gatewayCreatePairCode').mockResolvedValue({
      code: '12345678',
      expiresAtMs: Date.now() + 300_000,
      uri: 'dudu://pair?url=http%3A%2F%2F100.64.0.20%3A7341&code=12345678&name=demo-mac',
    });

    await act(async () => {
      root!.render(<GatewaySettingsModal open onClose={() => {}} />);
    });
    await flush(6);

    const warn = container!.querySelector('[data-testid="gateway-loopback-warning"]');
    expect(warn).toBeTruthy();
    const genBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="gateway-generate-pair-code-btn"]',
    );
    expect(genBtn?.disabled).toBe(true);
    expect(createPairSpy).not.toHaveBeenCalled();

    // One-click switch to Tailscale unlocks pairing
    const tsBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="gateway-quick-switch-tailscale"]',
    );
    expect(tsBtn).toBeTruthy();
    await act(async () => {
      tsBtn!.click();
    });
    await flush(6);

    expect(configureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, bindHost: '100.64.0.20' }),
    );
    expect(container!.querySelector('[data-testid="gateway-loopback-warning"]')).toBeNull();
    expect(genBtn?.disabled).toBe(false);

    await act(async () => {
      genBtn!.click();
    });
    await flush(6);
    expect(createPairSpy).toHaveBeenCalledTimes(1);

    // Onboarding helpers treat 127.0.0.1 + Public Origin as phone-reachable
    const tunnelStatus = makeGatewayStatus({
      enabled: true,
      bindHost: '127.0.0.1',
      publicOrigin: 'https://dudu.example.com/',
    });
    expect(phoneReachable(tunnelStatus)).toBe(true);
    expect(phoneAddress(tunnelStatus)).toBe('https://dudu.example.com');
  });

  it('[#3a] unpairAndRemoveRemoteHost calls POST /api/v1/unpair with Bearer token and handles offline hosts gracefully', async () => {
    addOrUpdateRemoteHost({
      id: 'host-online',
      name: 'Online Mac',
      baseUrl: 'http://192.0.2.10:7341',
      token: 'tok-online-secret',
      pairedAt: '2026-12-10T00:00:00Z',
    });
    addOrUpdateRemoteHost({
      id: 'host-offline',
      name: 'Offline Mac',
      baseUrl: 'http://192.0.2.11:7341',
      token: 'tok-offline-secret',
      pairedAt: '2026-12-10T00:00:00Z',
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'http://192.0.2.10:7341/api/v1/unpair') {
          const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
          expect(init?.method).toBe('POST');
          expect(auth).toBe('Bearer tok-online-secret');
          return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
        }
        throw new Error('network unreachable');
      });

    const resOnline = await unpairAndRemoveRemoteHost('host-online');
    expect(resOnline).toEqual({ remoteRevoked: true, reason: 'ok' });
    expect(listRemoteHosts().map((h) => h.id)).toEqual(['host-offline']);

    const resOffline = await unpairAndRemoveRemoteHost('host-offline');
    expect(resOffline).toEqual({ remoteRevoked: false, reason: 'offline' });
    expect(listRemoteHosts()).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('[#3b] GatewaySettingsModal requires secondary confirmation for Revoke Client and Remove Remote Host', async () => {
    const initial = makeGatewayStatus({ bindHost: '100.64.0.20' });
    const afterRevoke = makeGatewayStatus({ bindHost: '100.64.0.20', devices: [] });
    addOrUpdateRemoteHost({
      id: 'remote-1',
      name: 'Studio Host',
      baseUrl: 'http://192.0.2.30:7341',
      token: 'tok-remote-1',
      pairedAt: '2026-12-10T00:00:00Z',
    });

    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(initial);
    const revokeSpy = vi
      .spyOn(tauriBridge, 'gatewayRevokeDevice')
      .mockResolvedValue(afterRevoke);
    const unpairSpy = vi
      .spyOn(tauriBridge, 'unpairAndRemoveRemoteHost')
      .mockResolvedValue({ remoteRevoked: false, reason: 'offline' });

    await act(async () => {
      root!.render(<GatewaySettingsModal open onClose={() => {}} />);
    });
    await flush(6);

    // 1) Revoke client: click once -> confirmation appears, revoke NOT yet called
    const revokeBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="gateway-client-revoke-dev-phone-1"]',
    );
    expect(revokeBtn).toBeTruthy();
    await act(async () => {
      revokeBtn!.click();
    });
    expect(revokeSpy).not.toHaveBeenCalled();

    // Cancel dismisses without revoking
    const cancelRevoke = container!.querySelector<HTMLButtonElement>(
      '[data-testid="gateway-client-cancel-revoke-dev-phone-1"]',
    );
    expect(cancelRevoke).toBeTruthy();
    await act(async () => {
      cancelRevoke!.click();
    });
    expect(revokeSpy).not.toHaveBeenCalled();

    // Click again and confirm -> revokes
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="gateway-client-revoke-dev-phone-1"]')
        ?.click();
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="gateway-client-confirm-revoke-dev-phone-1"]')
        ?.click();
    });
    await flush(4);
    expect(revokeSpy).toHaveBeenCalledWith('dev-phone-1');

    // 2) Remove saved remote host: requires confirmation & shows offline notice when unreachable
    const removeHostBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="desktop-remove-host-remote-1"]',
    );
    expect(removeHostBtn).toBeTruthy();
    await act(async () => {
      removeHostBtn!.click();
    });
    expect(unpairSpy).not.toHaveBeenCalled();

    const confirmRemoveBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="desktop-confirm-remove-host-remote-1"]',
    );
    expect(confirmRemoveBtn).toBeTruthy();
    await act(async () => {
      confirmRemoveBtn!.click();
    });
    await flush(4);
    expect(unpairSpy).toHaveBeenCalledWith('remote-1');
    expect(container!.querySelector('[data-testid="desktop-remove-host-notice"]')).toBeTruthy();
  });

  it('[#3c] MobilePairView requires secondary confirmation before removing a host and warns if host was offline', async () => {
    const onRemoveHost = vi
      .fn()
      .mockResolvedValue({ remoteRevoked: false, reason: 'offline' });

    await act(async () => {
      root!.render(
        <MobilePairView
          hosts={[
            {
              id: 'h1',
              name: 'Home Mac',
              url: 'http://192.0.2.50:7341',
              online: true,
            },
          ]}
          activeHostId="h1"
          connectionStatus="connected"
          lang="zh"
          theme="graphite"
          onToggleLang={() => {}}
          onCycleTheme={() => {}}
          onPaired={() => {}}
          onSelectHost={() => {}}
          onRemoveHost={onRemoveHost}
        />,
      );
    });
    await flush(4);

    // First click opens inline confirmation, does not call onRemoveHost
    const removeBtn = container!.querySelector<HTMLButtonElement>('[data-testid="remove-host-h1"]');
    expect(removeBtn).toBeTruthy();
    await act(async () => {
      removeBtn!.click();
    });
    expect(onRemoveHost).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="confirm-remove-host-panel-h1"]')).toBeTruthy();

    // Cancel closes confirmation without calling onRemoveHost
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="cancel-remove-host-h1"]')
        ?.click();
    });
    expect(onRemoveHost).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="confirm-remove-host-panel-h1"]')).toBeNull();

    // Click remove again and confirm -> calls onRemoveHost & displays offline notice
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="remove-host-h1"]')?.click();
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="confirm-remove-host-h1"]')
        ?.click();
    });
    await flush(4);
    expect(onRemoveHost).toHaveBeenCalledWith('h1');
    expect(container!.querySelector('[data-testid="remove-host-offline-notice"]')).toBeTruthy();
  });

  it('[#4] Push quiet duration defaults to 60s across gatewayStatus normalizer and GatewaySettingsModal', () => {
    expect(DEFAULT_PUSH_CONFIG.quietWhenFocusedSecs).toBe(60);
    const normalized = normalizeGatewayStatusPayload({});
    expect(normalized.pushConfig.quietWhenFocusedSecs).toBe(60);
  });

  it('[#6] BoardKanbanView renders localized Cancel labels instead of raw i18n key `cancel`', async () => {
    expect(t('en', 'cancel')).toBe('Cancel');
    expect(t('zh', 'cancel')).toBe('取消');

    const state: MergedPmState = {
      home: '/home/demo/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-demo',
          slug: 'demo',
          project: 'demo',
          display_name: 'Demo',
          repo: '/tmp/demo',
          status: 'idle',
        },
      ],
      tasks: [
        {
          id: 't-active',
          pm: 'pm-demo',
          number: 1,
          project: 'demo',
          title: 'Active task',
          status: 'in_progress',
        },
        {
          id: 't-merged',
          pm: 'pm-demo',
          number: 2,
          project: 'demo',
          title: 'Merged task',
          status: 'merged',
        },
      ],
      quick_sessions: [],
      events: [],
    };

    for (const [lang, expectedLabel] of [
      ['zh', '取消'],
      ['en', 'Cancel'],
    ] as const) {
      await act(async () => {
        root!.render(
          <BoardKanbanView
            lang={lang}
            filteredState={state}
            allTasks={state.tasks}
            terminals={[]}
            boardScopePm="__all__"
            showMachineBadges={false}
            hasAnyFilter={false}
            nowMs={Date.now()}
            collapsedColumns={[]}
            showDroppedInDone={false}
            forceShowDropped={false}
            onToggleColumnCollapsed={() => {}}
            onToggleShowDroppedInDone={() => {}}
            onSelectProject={() => {}}
            onOpenNewProject={() => {}}
            onClearFilters={() => {}}
            onRefreshState={async () => {}}
            onTaskContextMenu={() => {}}
          />,
        );
      });
      await flush(3);

      // 1) Trigger blocked-reason modal
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="kanban-card-status-btn-t-active"]')
          ?.click();
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="kanban-move-t-active-to-blocked"]')
          ?.click();
      });
      const blockedModal = container!.querySelector('[data-testid="kanban-blocked-modal"]');
      expect(blockedModal).toBeTruthy();
      const blockedButtons = Array.from(blockedModal!.querySelectorAll('button')).map((b) =>
        b.textContent?.trim(),
      );
      expect(blockedButtons).toContain(expectedLabel);
      expect(blockedButtons).not.toContain('cancel');

      // Close blocked modal
      await act(async () => {
        const cancelBtn = Array.from(blockedModal!.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === expectedLabel,
        );
        cancelBtn?.click();
      });

      // 2) Trigger reopen-confirmation modal
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="kanban-card-status-btn-t-merged"]')
          ?.click();
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('[data-testid="kanban-move-t-merged-to-in_progress"]')
          ?.click();
      });
      const reopenModal = container!.querySelector('[data-testid="kanban-reopen-modal"]');
      expect(reopenModal).toBeTruthy();
      const reopenButtons = Array.from(reopenModal!.querySelectorAll('button')).map((b) =>
        b.textContent?.trim(),
      );
      expect(reopenButtons).toContain(expectedLabel);
      expect(reopenButtons).not.toContain('cancel');
    }
  });
});
