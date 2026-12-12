// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { GatewayStatusPayload, PmRecord, SetupStatusPayload } from '../../../bridge/types';
import { ONBOARDING_STORAGE_KEY } from '../../../domain/onboarding';
import { AppProvider, useApp } from '../../../state/AppContext';
import { Onboarding } from '../Onboarding';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const facts = (over: Record<string, unknown>) => ({
  label: 'x',
  home: '~/.x',
  detected: true,
  skill_present: false,
  script_matches: true,
  ...over,
});

function setupStatus(skills: Set<string>): SetupStatusPayload {
  return {
    agents: {
      claude: facts({ cli_path: '/usr/local/bin/claude', signed_in: true, skill_present: skills.has('claude') }),
      codex: facts({ cli_path: '/usr/local/bin/codex', signed_in: true, skill_present: skills.has('codex') }),
      agy: facts({ cli_path: null, detected: false }),
    },
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  } as unknown as SetupStatusPayload;
}

function gatewayStatus(over: Partial<GatewayStatusPayload> = {}): GatewayStatusPayload {
  return {
    running: true,
    enabled: true,
    bindHost: '127.0.0.1',
    port: 7341,
    listenUrls: [],
    publicOrigin: null,
    hostName: 'demo-mac',
    interfaces: [{ name: 'en0', ip: '192.0.2.20', kind: 'lan' }],
    activePairCode: null,
    devices: [],
    pushConfig: {
      enabled: false,
      quietWhenFocusedSecs: 120,
      notifyBlocked: true,
      notifyPmDialog: true,
      notifyPmReply: false,
      channel: 'bark',
      barkConfigured: false,
      webhookConfigured: false,
      ntfyUrl: 'https://ntfy.sh',
      ntfyTopic: null,
    },
    ...over,
  } as unknown as GatewayStatusPayload;
}

function mockHost(pms: Partial<PmRecord>[], { platform = 'macos' }: { platform?: string } = {}) {
  const skills = new Set<string>();
  let gw = gatewayStatus();
  vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
  vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
    platform,
    homeDir: '/home/demo',
    ledgerHome: '/home/demo/.dudu',
    hcAvailable: true,
    hcPath: 'bundled',
    hcVersion: '1.0.0',
    pythonPath: '/py',
    pmlibAvailable: true,
    pmlibVersion: '0.1.0',
    gitAvailable: true,
    gitPath: '/usr/bin/git',
    gitVersion: '2.47',
    bundledPython: true,
    bundledPmlib: true,
    bundledHc: true,
  });
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
    home: '/home/demo/.dudu',
    lang: 'en',
    pms: pms as PmRecord[],
    tasks: [],
    events: [],
  });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockImplementation(async () => setupStatus(skills));
  const runSpy = vi.spyOn(tauriBridge, 'pmSetupRun').mockImplementation(async (opts) => {
    const agents = Array.isArray(opts) ? opts : (opts?.agents ?? []);
    for (const a of agents) skills.add(a);
    return { code: 0, stdout: '', stderr: '' };
  });
  const discoverSpy = vi.spyOn(tauriBridge, 'discoverAgentProjects').mockResolvedValue({
    projects: [
      { path: '/home/demo/code/web', name: 'web', sources: ['codex', 'claude'], lastActiveAt: null, branch: 'main', git: true },
      { path: '/home/demo/code/api', name: 'api', sources: ['claude'], lastActiveAt: null, branch: 'dev', git: true },
    ],
    warnings: [{ source: 'agy', reason: 'timeout' }],
  });
  const execSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{"ok":true}', stderr: '' });
  vi.spyOn(tauriBridge, 'gatewayStatus').mockImplementation(async () => gw);
  const configureSpy = vi.spyOn(tauriBridge, 'gatewayConfigure').mockImplementation(async (input) => {
    gw = gatewayStatus({ ...gw, enabled: input.enabled, bindHost: input.bindHost });
    return gw;
  });
  vi.spyOn(tauriBridge, 'gatewayCreatePairCode').mockImplementation(async () => ({
    code: '48213907',
    uri: 'dudu://pair?code=48213907',
    expiresAtMs: Date.now() + 300_000,
  }));
  const pairPhone = () => {
    gw = gatewayStatus({ ...gw, devices: [{ id: 'd1', name: 'Test phone', pairedAt: 1, lastSeenAt: 1 }] as never });
  };
  return { runSpy, discoverSpy, execSpy, configureSpy, pairPhone };
}

function QuickSetupTrigger() {
  const { openOnboarding } = useApp();
  return (
    <button type="button" data-testid="open-quick-setup" onClick={() => openOnboarding('revisit')}>
      open
    </button>
  );
}

describe('Onboarding', () => {
  let container: HTMLDivElement;
  let root: Root;
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = async (id: string) => {
    const el = q(id);
    expect(el, id).toBeTruthy();
    await act(async () => el?.click());
  };
  const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function mount() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <AppProvider>
          <QuickSetupTrigger />
          <Onboarding />
        </AppProvider>,
      );
    });
    await flush(50);
  }

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('walks a new user through all four steps in shell A', async () => {
    localStorage.setItem('dudu.lang', 'en');
    const host = mockHost([]);
    await mount();

    expect(q('onboarding-shell-a')).toBeTruthy();
    await click('onboarding-start');
    await flush(50);
    expect(q('onboarding-step-agents')).toBeTruthy();
    expect(q('onboarding-agent-agy')?.dataset.state).toBe('missing');
    expect(q('onboarding-skill-bar')).toBeTruthy();

    // "Install skills & continue": one installer run per ready agent, then the next step.
    await click('onboarding-next');
    await flush(50);
    expect(host.runSpy.mock.calls.map(([o]) => (Array.isArray(o) ? o : o?.agents))).toEqual([['claude'], ['codex']]);
    expect(q('onboarding-step-project')).toBeTruthy();

    await click('onboarding-proj-discover');
    await flush(50);
    expect(host.discoverSpy).toHaveBeenCalledWith(['claude', 'codex'], []);
    expect(container.querySelectorAll('[data-testid="onboarding-discover-row"]')).toHaveLength(2);
    expect(q('onboarding-source-warning')?.textContent).toContain('Antigravity');

    await click('onboarding-next');
    await flush(50);
    const args = host.execSpy.mock.calls[0][0];
    expect(args).toEqual(['start', '--folder', '/home/demo/code/web', '--name', 'web', '--kind', 'codex', '--json']);
    expect(q('onboarding-step-phone')).toBeTruthy();

    // Loopback: pairing is greyed out until the gateway listens on the LAN.
    const tabs = () => Array.from(q('onboarding')?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    await act(async () => tabs()[2].click());
    await flush(20);
    expect(q('onboarding-pair-blocked')).toBeTruthy();
    expect((q('onboarding-gen-code') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => tabs()[1].click());
    await flush(20);
    expect(q('onboarding-loop-warning')).toBeTruthy();
    await click('onboarding-net-lan');
    await flush(50);
    expect(host.configureSpy.mock.calls[0][0]).toMatchObject({ enabled: true, bindHost: '192.0.2.20' });
    expect(q('onboarding-loop-warning')).toBeNull();

    await act(async () => tabs()[2].click());
    await click('onboarding-gen-code');
    await flush(20);
    expect(q('onboarding-pair-code')?.textContent).toBe('4821 3907');
    host.pairPhone();
    await flush(3000);
    expect(q('onboarding-paired')?.textContent).toContain('Test phone');

    await click('onboarding-next');
    await flush(20);
    expect(q('onboarding-done')).toBeTruthy();
    await click('onboarding-enter');
    expect(q('onboarding')).toBeNull();
    const rec = JSON.parse(localStorage.getItem(ONBOARDING_STORAGE_KEY) ?? '{}');
    expect(rec.completedSteps).toEqual(['welcome', 'agents', 'project', 'phone']);
    expect(rec.completedAt).toEqual(expect.any(Number));
  });

  it('opens without waiting for the remote poll, with a window drag area clear of the traffic lights', async () => {
    mockHost([]);
    // A paired machine that never answers must not hold back the first-run setup.
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockReturnValue(new Promise(() => {}));
    await mount();
    expect(q('onboarding-shell-a')).toBeTruthy();
    expect(q('onboarding-drag-a')?.hasAttribute('data-tauri-drag-region')).toBe(true);
    expect(q('onboarding')?.hasAttribute('data-mac')).toBe(true);
  });

  it('does not open when the first project read fails and nothing is cached', async () => {
    // An existing user whose ledger could not be read looks like a new one: leave them alone.
    mockHost([]);
    vi.spyOn(tauriBridge, 'pmState').mockRejectedValue(new Error('pmlib is not available'));
    await mount();
    expect(q('onboarding')).toBeNull();
  });

  it('drags shell B only from the macOS rail top, never over the main column', async () => {
    mockHost([{ name: 'web', repo: '/home/demo/code/web' }], { platform: 'linux' });
    await mount();
    await click('open-quick-setup');
    await flush(50);
    expect(q('onboarding-shell-b')).toBeTruthy();
    expect(q('onboarding')?.hasAttribute('data-mac')).toBe(false);
    expect(q('onboarding-drag-b')).toBeNull();
  });

  it('leaves an existing user alone and opens shell B from quick setup', async () => {
    mockHost([{ name: 'web', repo: '/home/demo/code/web' }]);
    await mount();
    expect(q('onboarding')).toBeNull();

    await click('open-quick-setup');
    await flush(50);
    expect(q('onboarding-shell-b')).toBeTruthy();
    expect(q('onboarding-step-agents')).toBeTruthy();
    expect(q('onboarding-drag-b')?.hasAttribute('data-tauri-drag-region')).toBe(true);
    expect(q('onboarding-drag-b')?.parentElement?.tagName).toBe('ASIDE');
    expect(q('onboarding-preview')?.textContent).toContain('web');

    await click('onboarding-skip');
    expect(q('onboarding')).toBeNull();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
  });

  it('remembers a skipped first run and does not reopen', async () => {
    mockHost([]);
    await mount();
    await click('onboarding-skip');
    await flush(20);
    expect(q('onboarding-done')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(ONBOARDING_STORAGE_KEY) ?? '{}').skippedAt).toEqual(expect.any(Number));

    act(() => root.unmount());
    container.remove();
    await mount();
    expect(q('onboarding')).toBeNull();
  });
});
