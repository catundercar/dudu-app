// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  addOrUpdateRemoteHost,
  ATTACHMENT_UPLOAD_TIMEOUT_MS,
  getConnectionStatus,
  getLastGatewaySeq,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  readBrowserFileAsBase64,
  remoteOnHcEvent,
  remoteOnLedgerChanged,
  remotePmState,
  remoteUploadBrowserFile,
  resetRemoteBridgeForTests,
  setActiveHostId,
} from '../bridge/remote';
import tauriBridge from '../bridge/tauri';
import type { HcTerminal, LedgerChangedEvent, PmRecord, PmStatePayload, QuickSessionRecord } from '../bridge/types';
import { allPmRows, QUICK_TARGET_KEY } from '../domain';
import { AppProvider } from '../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  getMobileProjectDotClassName,
  getMobileProjectDotState,
  getMobileProjectDotStyle,
  MobileComposer,
  MobileConversationView,
  MobileHomeView,
  MobileNewProjectSheet,
  MobileQuickConversationView,
  MobileShell,
  MobileTokensSheet,
  MobileWorkbenchSheet,
  mobileHostAdapter,
  normalizeGatewayUrl,
  resetMobileHostAdapterStore,
} from '../components/mobile';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeQuickSession(overrides: Partial<QuickSessionRecord>): QuickSessionRecord {
  return {
    id: 'q-1',
    sourceId: 'q-1',
    title: 'Quick Session',
    title_source: 'user',
    profile: 'default',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    effort: '',
    terminal: 't1',
    pane: 'hc:t1',
    machine: '',
    cwd: '/tmp/quick/q-1/work',
    turn_count: 1,
    scratch_files_count: 0,
    last_active_ms: Date.now(),
    status: 'idle',
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    ...overrides,
  };
}

describe('Walkthrough Batch 3: iOS / Android P1-14..P1-22 & P2-6 regressions', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let origBridgeProps: Partial<Record<keyof ExtendedMobileBridge, unknown>> = {};
  const originalUserAgent = navigator.userAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();

    container = document.createElement('div');
    document.body.appendChild(container);

    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    origBridgeProps = {
      listRemoteHosts: ext.listRemoteHosts,
      getActiveHostId: ext.getActiveHostId,
      setActiveHostId: ext.setActiveHostId,
      removeRemoteHost: ext.removeRemoteHost,
      getConnectionStatus: ext.getConnectionStatus,
      onConnectionStatusChange: ext.onConnectionStatusChange,
      uploadBrowserFile: ext.uploadBrowserFile,
    };

    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      configurable: true,
    });
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as unknown as { __DUDU_ANDROID__?: unknown }).__DUDU_ANDROID__;
    delete (window as unknown as { __DUDU_HANDLE_BACK__?: unknown }).__DUDU_HANDLE_BACK__;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    for (const [k, v] of Object.entries(origBridgeProps)) {
      if (v === undefined) {
        delete (ext as Record<string, unknown>)[k];
      } else {
        (ext as Record<string, unknown>)[k] = v;
      }
    }
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true,
    });
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as unknown as { __DUDU_ANDROID__?: unknown }).__DUDU_ANDROID__;
    delete (window as unknown as { __DUDU_HANDLE_BACK__?: unknown }).__DUDU_HANDLE_BACK__;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
  });

  // -------------------------------------------------------------------------
  // P1-14: Stop calling unregistered desktop tray/notification IPC on mobile/remote
  // -------------------------------------------------------------------------
  it('[P1-14] skips update_tray_summary and send_notification IPC in mobile or remote mode even inside Tauri', async () => {
    const invokeMock = vi.mocked(invoke);
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};

    // 1. Mobile (Android/iOS) Tauri v2 shell: must never invoke desktop-only IPC commands
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });
    await tauriBridge.updateTraySummary(2, [{ project: 'dudu', title: 'Approve' }]);
    await tauriBridge.sendNotification('dudu', 'Waiting');
    expect(invokeMock).not.toHaveBeenCalled();

    // 2. Desktop in remote mode: also skips desktop-only IPC commands
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      configurable: true,
    });
    addOrUpdateRemoteHost({
      id: 'remote-mac',
      name: 'Mac Studio',
      baseUrl: 'http://100.64.0.10:7341',
      token: 'tok-1',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    setActiveHostId('remote-mac');
    await tauriBridge.updateTraySummary(1, []);
    await tauriBridge.sendNotification('dudu', 'Waiting');
    expect(invokeMock).not.toHaveBeenCalled();

    // 3. Desktop in local mode: invokes normally
    setActiveHostId('local');
    await tauriBridge.updateTraySummary(1, []);
    await tauriBridge.sendNotification('dudu', 'Waiting');
    expect(invokeMock).toHaveBeenCalledWith('update_tray_summary', { waitingCount: 1, items: [] });
    expect(invokeMock).toHaveBeenCalledWith('send_notification', {
      title: 'dudu',
      body: 'Waiting',
      project: null,
      threadId: null,
    });
  });

  // -------------------------------------------------------------------------
  // P1-15: Multi-host switch / remove anti-crosstalk, reconnecting state, cache clearing
  // -------------------------------------------------------------------------
  it('[P1-15] ignores stale Host A 401/network errors after switching to Host B, sets reconnecting on switch, and refreshes after removing active host', async () => {
    addOrUpdateRemoteHost({
      id: 'host-a',
      name: 'Host A',
      baseUrl: 'http://host-a.example:7341',
      token: 'tok-a',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    addOrUpdateRemoteHost({
      id: 'host-b',
      name: 'Host B',
      baseUrl: 'http://host-b.example:7341',
      token: 'tok-b',
      pairedAt: '2026-11-30T00:00:01Z',
    });
    setActiveHostId('host-a');

    let resolveHostA!: (resp: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (String(url).endsWith('/api/v1/unpair')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, revoked: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (String(url).includes('host-a.example')) {
        return new Promise<Response>((resolve) => {
          resolveHostA = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ home: '/state', lang: 'zh', pms: [], tasks: [], events: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // Start in-flight request to Host A
    const hostAPromise = remotePmState();
    // Switch to Host B and succeed on Host B
    setActiveHostId('host-b');
    await remotePmState();
    expect(getConnectionStatus()).toBe('polling');

    // Now stale Host A returns 401 -> MUST NOT flip Host B status to 'unauthorized'!
    resolveHostA(
      new Response(JSON.stringify({ error: 'revoked' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(hostAPromise).rejects.toThrow();
    expect(getConnectionStatus()).toBe('polling');

    // mobileHostAdapter.setActiveHostId emits 'reconnecting' (not immediately 'connected')
    const emitted: string[] = [];
    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    delete ext.setActiveHostId;
    delete ext.onConnectionStatusChange;
    const unsub = mobileHostAdapter.onConnectionStatusChange((st) => emitted.push(st));
    await mobileHostAdapter.setActiveHostId('host-b');
    expect(emitted).toContain('reconnecting');
    expect(emitted).not.toContain('connected');
    unsub();

    // MobileShell removing active host when another host remains triggers full refresh
    let hosts = [
      { id: 'host-a', name: 'Host A', url: 'http://host-a.example:7341', online: true },
      { id: 'host-b', name: 'Host B', url: 'http://host-b.example:7341', online: true },
    ];
    let currentHost = 'host-a';
    ext.listRemoteHosts = vi.fn(async () => hosts);
    ext.getActiveHostId = vi.fn(async () => currentHost);
    ext.setActiveHostId = vi.fn(async (id: string | null) => {
      currentHost = id || '';
    });
    ext.removeRemoteHost = vi.fn(async (id: string) => {
      hosts = hosts.filter((h) => h.id !== id);
      if (currentHost === id) currentHost = hosts[0]?.id ?? '';
    });
    ext.getConnectionStatus = vi.fn(async () => 'connected');
    ext.onConnectionStatusChange = vi.fn(() => () => {});

    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/state',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    const pmRemoteSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    const pmTokensSpy = vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // Open Host Switcher (Pair view)
    const hostBtn = container.querySelector('[data-testid="active-host-pill"]') as HTMLButtonElement;
    expect(hostBtn).toBeTruthy();
    await act(async () => {
      hostBtn.click();
    });
    await flush();

    const beforeStateCalls = pmStateSpy.mock.calls.length;
    const beforeRemoteCalls = pmRemoteSpy.mock.calls.length;
    const beforeTokensCalls = pmTokensSpy.mock.calls.length;

    const removeBtn = container.querySelector('[data-testid="remove-host-host-a"]') as HTMLButtonElement;
    expect(removeBtn).toBeTruthy();
    await act(async () => {
      removeBtn.click();
    });
    await flush();

    // Secondary confirmation is required before removing the host
    expect(pmStateSpy.mock.calls.length).toBe(beforeStateCalls);
    const confirmRemoveBtn = container.querySelector(
      '[data-testid="confirm-remove-host-host-a"]',
    ) as HTMLButtonElement;
    expect(confirmRemoveBtn).toBeTruthy();
    await act(async () => {
      confirmRemoveBtn.click();
    });
    await flush(6);

    expect(pmStateSpy.mock.calls.length).toBeGreaterThan(beforeStateCalls);
    expect(pmRemoteSpy.mock.calls.length).toBeGreaterThan(beforeRemoteCalls);
    expect(pmTokensSpy.mock.calls.length).toBeGreaterThan(beforeTokensCalls);
  });

  // -------------------------------------------------------------------------
  // P1-16: MobileTokensSheet forwards machine and isolates remote vs local same-slug projects
  // -------------------------------------------------------------------------
  it('[P1-16] passes pm.machine to pmTokens(bareSlug, force, machine) and prevents remote/local same-slug token crosstalk', async () => {
    const localPm: PmRecord = {
      name: 'pm-issues',
      slug: 'issues',
      project: 'issues',
      display_name: 'Local Issues',
      repo: '/tmp/local/issues',
      status: 'idle',
    };
    const remotePm: PmRecord = {
      name: 'dev/pm-issues',
      sourceName: 'pm-issues',
      slug: 'issues',
      project: 'issues',
      display_name: '工单处理',
      machine: 'dev',
      repo: '/srv/dev/issues',
      status: 'done',
    };

    const pmTokensSpy = vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: 'issues',
      machine: 'dev',
      projects: {
        'dev/issues': {
          pm_name: 'dev/pm-issues',
          project: 'issues',
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 9_800_000,
                input_tokens: 4_000_000,
                output_tokens: 800_000,
                cache_read_tokens: 5_000_000,
                cache_write_tokens: 0,
                prompt_tokens: 9_000_000,
                requests: 42,
                errors: 0,
                tasks: 2,
                sessions: 3,
                cost_usd: 12.34,
                cache_savings_usd: 0,
                cache_hit_rate: 0.55,
              },
              buckets: [],
              by_model: [],
              by_task: [],
              by_agent: [],
            },
          },
        },
      },
    });

    // Initial tokenData only has LOCAL `issues` (1.1M), NOT `dev/issues`
    const localOnlyData = {
      scan_ms: 10,
      projects: {
        issues: {
          pm_name: 'pm-issues',
          project: 'issues',
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 1_100_000,
                input_tokens: 500_000,
                output_tokens: 100_000,
                cache_read_tokens: 500_000,
                cache_write_tokens: 0,
                prompt_tokens: 1_000_000,
                requests: 5,
                errors: 0,
                tasks: 1,
                sessions: 1,
                cost_usd: 1.0,
                cache_hit_rate: 0.5,
                pm_tokens: 0,
                pm_cost_usd: 0,
                pm_requests: 0,
                pm_sessions: 0,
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

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <MobileTokensSheet
          open
          initialScope="dev/pm-issues"
          activePm={remotePm}
          pms={[localPm, remotePm]}
          lang="zh"
          tokenData={localOnlyData}
          onClose={() => {}}
        />,
      );
    });
    await flush();

    // Must NOT match local `issues`, must call pmTokens('issues', false, 'dev')!
    expect(pmTokensSpy).toHaveBeenCalledWith('issues', false, 'dev');
    // And renders remote `dev/issues` tokens (9.8M) and display name (工单处理), NOT local 1.1M
    expect(container.textContent).toContain('9.8M');
    expect(container.textContent).toContain('工单处理');
    expect(container.textContent).not.toContain('1.1M');
  });

  // -------------------------------------------------------------------------
  // P1-17: MobileWorkbenchSheet normalizes repo_docs / instructions root & readLocalFileBase64 fallback
  // -------------------------------------------------------------------------
  it('[P1-17] normalizes repo_docs root to repo and falls back to readLocalFileBase64 for non-sensitive repo files', async () => {
    const pm: PmRecord = {
      name: 'pm-dudu',
      slug: 'dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      status: 'idle',
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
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

    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args) => {
      if (sub === 'file') {
        expect(args).toEqual(['--root', 'repo', '--', 'dudu', 'briefs/guide.md']);
        throw new Error('file not tracked');
      }
      return {};
    });
    const base64Spy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'text/markdown',
      bytes: 21,
      dataBase64: Buffer.from('# Mobile Fallback OK!', 'utf8').toString('base64'),
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            onClose={() => {}}
            initialTab="library"
            initialTarget={{
              kind: 'doc',
              root: 'repo_docs',
              path: 'briefs/guide.md',
              title: 'guide.md',
              nonce: 1,
            }}
          />
        </AppProvider>,
      );
    });
    await flush(6);

    expect(querySpy).toHaveBeenCalledWith(
      'file',
      ['--root', 'repo', '--', 'dudu', 'briefs/guide.md'],
      expect.toSatisfy((m: unknown) => m === null || m === ''),
    );
    expect(base64Spy).toHaveBeenCalledWith(
      '/Users/user/project/repos/dudu/briefs/guide.md',
      expect.toSatisfy((m: unknown) => m === null || m === ''),
      1_000_000,
    );
    expect(container.textContent).toContain('Mobile Fallback OK!');
  });

  // -------------------------------------------------------------------------
  // P1-18: MobileComposer 25 MiB check, visible error, rollback on fail; Quick attachment-only send
  // -------------------------------------------------------------------------
  it('[P1-18] enforces 25 MiB upload limit, surfaces MobileComposer upload errors, rolls back on send failure, and allows attachment-only Quick send', async () => {
    // 1. readBrowserFileAsBase64 rejects >25 MiB non-image before reading
    const bigVideo = new File(['x'], 'demo.mp4', { type: 'video/mp4' });
    Object.defineProperty(bigVideo, 'size', { value: MAX_ATTACHMENT_UPLOAD_BYTES + 1024 });
    await expect(readBrowserFileAsBase64(bigVideo)).rejects.toThrow(/25 MiB/i);

    // 2. remoteUploadBrowserFile uses generous upload timeout (60s)
    addOrUpdateRemoteHost({
      id: 'up-host',
      name: 'Upload Host',
      baseUrl: 'http://192.168.1.50:7341',
      token: 'tok-up',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    setActiveHostId('up-host');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ path: '/tmp/ok.txt', name: 'ok.txt', bytes: 2, isImage: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const smallFile = new File(['hi'], 'ok.txt', { type: 'text/plain' });
    const uploaded = await remoteUploadBrowserFile(smallFile, { projectSlug: 'dudu' });
    expect(uploaded.path).toBe('/tmp/ok.txt');
    expect(timeoutSpy.mock.calls.some((call) => call[1] === ATTACHMENT_UPLOAD_TIMEOUT_MS)).toBe(true);
    vi.unstubAllGlobals();

    // 3. MobileComposer shows upload error banner & rolls back text/quotes/attachments when onSubmit fails
    const pm: PmRecord = { name: 'pm-dudu', slug: 'dudu', project: 'dudu', repo: '/tmp/dudu', status: 'idle' };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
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
    vi.spyOn(mobileHostAdapter, 'uploadBrowserFile').mockRejectedValueOnce(new Error('Upload 502'));

    const onSubmit = vi.fn(async () => false);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileComposer pm={pm} tasks={[]} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flush();

    // Trigger file input change with a failing file -> visible error banner appears
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const failFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [failFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    const errEl = container.querySelector('[data-testid="mobile-composer-upload-error"]');
    expect(errEl?.textContent).toContain('Upload 502');

    // Type text and submit -> onSubmit returns false -> draft text rolls back into textarea!
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(textarea, 'Keep my draft on fail');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn.click();
    });
    await flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('Keep my draft on fail');

    // 4. MobileQuickConversationView allows attachment-only send
    await act(async () => {
      root?.unmount();
    });
    const quickSession = makeQuickSession({
      id: 'q-attach',
      sourceId: 'q-attach',
      title: 'Quick Attach',
      status: 'idle',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [quickSession],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({ turns: [] });
    vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/quick-shot.png',
      name: 'quick-shot.png',
      bytes: 120,
      isImage: true,
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-attach"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await flush();

    const quickFileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(quickFileInput).toBeTruthy();
    const imgFile = new File(['png'], 'quick-shot.png', { type: 'image/png' });
    Object.defineProperty(quickFileInput, 'files', { value: [imgFile], configurable: true });
    await act(async () => {
      quickFileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    const quickSendBtn = container.querySelector('[data-testid="quick-conv-send-btn"]') as HTMLButtonElement;
    expect(quickSendBtn).toBeTruthy();
    expect(quickSendBtn.disabled).toBe(false);
    await act(async () => {
      quickSendBtn.click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalled();
    const sentArgv = pmExecSpy.mock.calls[0]?.[0] as string[];
    expect(sentArgv).toContain('--attachment');
    expect(sentArgv).toContain('/tmp/quick-shot.png');
    expect(sentArgv.some((a) => a.startsWith('--text=') && a.length > '--text='.length)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // P1-19: Unified normalizeGatewayUrl (172.16-31.x.x & *.local stay http://)
  // -------------------------------------------------------------------------
  it('[P1-19] normalizes 172.16-31.x.x and *.local hosts to http:// instead of https://', () => {
    expect(normalizeGatewayUrl('172.16.0.5:7341')).toBe('http://172.16.0.5:7341');
    expect(normalizeGatewayUrl('172.31.255.10:7341/')).toBe('http://172.31.255.10:7341');
    expect(normalizeGatewayUrl('macbook.local:7341')).toBe('http://macbook.local:7341');
    expect(normalizeGatewayUrl('Mac-Studio.local:7341/api/v1/')).toBe(
      'http://mac-studio.local:7341',
    );
    expect(normalizeGatewayUrl('https://dudu.example.com/')).toBe('https://dudu.example.com');
    expect(normalizeGatewayUrl('wss://gw.ts.net:7341/api/v1')).toBe('https://gw.ts.net:7341');
  });

  // -------------------------------------------------------------------------
  // P1-20: Promoted banner display_name & allPmRows namedProjects slug deduplication
  // -------------------------------------------------------------------------
  it('[P1-20] shows project display_name in Quick promoted banner and deduplicates live terminals by pm.slug in allPmRows', async () => {
    const remotePm: PmRecord = {
      name: 'dev/pm-issues',
      sourceName: 'pm-issues',
      slug: 'issues',
      project: '工单处理',
      display_name: '工单处理',
      repo: '/srv/dev/issues',
      machine: 'dev',
      status: 'done',
    };
    const liveTerm: HcTerminal = {
      address: 'dev/t9x1',
      argv: ['claude'],
      cwd: '/srv/dev/issues',
      created_ms: Date.now(),
      state: 'live',
      status: { state: 'idle' },
      labels: { pm: 'issues' },
    };

    // Even when terminal isn't matched via exact pm.terminal, allPmRows MUST NOT duplicate bare slug `issues`!
    const rows = allPmRows(
      { lang: 'zh', pms: [remotePm], tasks: [], quick_sessions: [], events: [] },
      [liveTerm],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe('工单处理');

    // Quick promoted banner displays `工单处理` instead of raw `issues`
    const promotedQuick = makeQuickSession({
      id: 'dev/q-prom',
      sourceId: 'q-prom',
      machine: 'dev',
      title: 'Triage Ticket',
      status: 'idle',
      promoted_to: 'issues',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [{ ...remotePm, name: 'pm-issues', machine: undefined }],
        tasks: [],
        quick_sessions: [{ ...promotedQuick, id: 'q-prom', machine: undefined }],
        events: [],
      },
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({ turns: [] });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="dev/q-prom"
            initialSession={promotedQuick}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await flush(6);

    const banner = container.querySelector('[data-testid="quick-conv-promoted-banner"]');
    expect(banner?.textContent).toContain('工单处理');
    expect(banner?.textContent).not.toContain('issues');
  });

  // -------------------------------------------------------------------------
  // P1-21: WS ready.missed triggers resync & ledger_changed(kind='quick') preserved
  // -------------------------------------------------------------------------
  it('[P1-21] triggers wake resync on ready.missed=true (including seq reset) and preserves ledger_changed kind="quick"', async () => {
    class MockWebSocket {
      static latest: MockWebSocket | null = null;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      sent: string[] = [];
      constructor(public url: string) {
        MockWebSocket.latest = this;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', MockWebSocket);

    addOrUpdateRemoteHost({
      id: 'ws-p121',
      name: 'WS Host',
      baseUrl: 'http://192.168.1.99:7341',
      token: 'tok-ws',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    setActiveHostId('ws-p121');

    const ledgerEvents: LedgerChangedEvent[] = [];
    const hcEvents: Array<{ method: string }> = [];
    const unsubLedger = await remoteOnLedgerChanged((ev) => ledgerEvents.push(ev));
    const unsubHc = await remoteOnHcEvent((ev) => hcEvents.push({ method: ev.method }));

    const sock = MockWebSocket.latest!;
    expect(sock).toBeTruthy();
    sock.onopen?.();

    // 1. Receive a normal quick ledger_changed event -> kind must remain 'quick'
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'ledger_changed',
        seq: 50,
        payload: { kind: 'quick', paths: ['/tmp/quick/q-1.json'] },
      }),
    } as MessageEvent);
    expect(ledgerEvents).toEqual([{ kind: 'quick', paths: ['/tmp/quick/q-1.json'] }]);
    expect(getLastGatewaySeq('ws-p121')).toBe(50);

    // 2. Receive `ready` frame with `missed: true` and lower seq (daemon restart) -> resync & seq reset
    ledgerEvents.length = 0;
    hcEvents.length = 0;
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'ready',
        seq: 3,
        missed: true,
        hostName: 'WS Host',
      }),
    } as MessageEvent);
    expect(getLastGatewaySeq('ws-p121')).toBe(3);
    expect(hcEvents.some((e) => e.method === 'missed')).toBe(true);
    expect(ledgerEvents.some((e) => e.kind === 'other' && e.paths.length === 0)).toBe(true);

    unsubLedger();
    unsubHc();
  });

  // -------------------------------------------------------------------------
  // P1-22: Android keyboard no double-subtraction & 4 LIFO back-button chains
  // -------------------------------------------------------------------------
  it('[P1-22] avoids Android keyboard height double-subtraction in MobileNewProjectSheet and intercepts all 4 LIFO back chains', async () => {
    const pm: PmRecord = {
      name: 'pm-project-a',
      slug: 'project-a',
      project: 'project-a',
      repo: '/work/project-a',
      status: 'idle',
    };
    const statePayload: PmStatePayload = {
      home: '/ledger',
      lang: 'zh',
      pms: [pm],
      tasks: [
        {
          id: 'task-a',
          sourceId: 'task-a',
          pm: 'pm-project-a',
          title: 'Build feature',
          status: 'in_progress',
        },
      ],
      quick_sessions: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], files: [], diff: '' });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});

    // 1. Android keyboard resize: innerHeight and vv.height BOTH shrink from 840 -> 520 (bottomOffset = 0, keyboardHeight = 320)
    const vvListeners = new Map<string, Set<() => void>>();
    const mockVv = {
      height: 840,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn);
      },
      emit(ev: string) {
        for (const fn of vvListeners.get(ev) ?? []) fn();
      },
    };
    Object.defineProperty(window, 'innerHeight', { value: 840, configurable: true, writable: true });
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileNewProjectSheet
            open
            activeHost={{ id: 'host-a', name: 'host-a', url: 'https://host-a.example' }}
            connectionStatus="connected"
            onClose={() => {}}
            onCreated={() => {}}
          />
        </AppProvider>,
      );
    });
    await flush();

    // Focus input & simulate Android MainActivity shrinking content by 320px
    const nameInput = container.querySelector('input') as HTMLInputElement;
    nameInput?.focus();
    Object.defineProperty(window, 'innerHeight', { value: 520, configurable: true, writable: true });
    mockVv.height = 520;
    await act(async () => {
      mockVv.emit('resize');
    });

    const sheetSurface = container.querySelector(
      '[data-testid="mobile-new-project-surface"]',
    ) as HTMLElement;
    expect(sheetSurface).toBeTruthy();
    const overlay = container.querySelector<HTMLElement>('[data-testid="mobile-new-project-sheet"]')!;
    expect(overlay.style.top).toBe('0px');
    expect(overlay.style.bottom).toBe('0px');
    expect(sheetSurface.style.maxHeight).toContain('100%');
    expect(sheetSurface.style.maxHeight).not.toContain('320px');

    // 2. MobileConversationView back chain: WorkbenchSheet diff -> thread -> index -> close
    await act(async () => {
      root?.unmount();
    });
    const convBackRef: { current: (() => boolean) | null } = { current: null };
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileConversationView
            onBackToProjects={() => {}}
            focusRequest={{ taskId: 'task-a', openThreadSheet: true, nonce: 1 }}
            onRegisterBackHandler={(fn) => {
              convBackRef.current = fn;
            }}
          />
        </AppProvider>,
      );
    });
    await flush(6);

    // Sheet opened on thread detail (`task-a`); push into diff
    const diffBtn = container.querySelector('[data-testid="sheet-open-diff-btn"]') as HTMLButtonElement;
    if (diffBtn) {
      await act(async () => {
        diffBtn.click();
      });
      await flush();
      // Back 1: diff -> thread detail
      await act(async () => {
        expect(convBackRef.current?.()).toBe(true);
      });
      await flush();
      expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeTruthy();
    }

    // Back 2: thread detail -> index
    await act(async () => {
      expect(convBackRef.current?.()).toBe(true);
    });
    await flush();
    expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeTruthy();

    // Back 3: index -> closes workbench sheet
    await act(async () => {
      expect(convBackRef.current?.()).toBe(true);
    });
    await flush();
    // Back 4: nothing left open -> returns false so MobileShell pops screen
    expect(convBackRef.current?.()).toBe(false);

    // 3. MobileHomeView back chain: quickPickerMenu -> quickDispatchOpen
    await act(async () => {
      root?.unmount();
    });
    const homeBackRef: { current: (() => boolean) | null } = { current: null };
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileHomeView
            hosts={[{ id: 'host-a', name: 'host-a', url: 'https://host-a.example' }]}
            activeHost={{ id: 'host-a', name: 'host-a', url: 'https://host-a.example' }}
            connectionStatus="connected"
            onOpenHostSwitcher={() => {}}
            onSelectProject={() => {}}
            onJumpToTriageQuestion={() => {}}
            onRegisterBackHandler={(fn) => {
              homeBackRef.current = fn;
            }}
          />
        </AppProvider>,
      );
    });
    await flush();

    // Open quick dispatch sheet
    const fab = container.querySelector('[data-testid="inbox-quick-composer-pill"]') as HTMLButtonElement;
    expect(fab).toBeTruthy();
    await act(async () => {
      fab.click();
    });
    await flush();

    // Switch target to Quick Agent so preset picker pill is available, then open preset picker menu
    const quickTargetBtn = container.querySelector(
      `[data-testid="quick-dispatch-proj-${QUICK_TARGET_KEY}"]`,
    ) as HTMLButtonElement;
    expect(quickTargetBtn).toBeTruthy();
    await act(async () => {
      quickTargetBtn.click();
    });
    await flush();
    const presetBtn = container.querySelector('[data-testid="quick-preset-pill"]') as HTMLButtonElement;
    expect(presetBtn).toBeTruthy();
    await act(async () => {
      presetBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-preset-picker"]')).toBeTruthy();
    // Back 1 closes quickPickerMenu while keeping quickDispatch sheet open
    await act(async () => {
      expect(homeBackRef.current?.()).toBe(true);
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-preset-picker"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-quick-dispatch-sheet"]')).toBeTruthy();
    // Back 2 closes quickDispatch sheet
    await act(async () => {
      expect(homeBackRef.current?.()).toBe(true);
    });
    await flush();
    expect(homeBackRef.current?.()).toBe(false);

    // 4. MobileQuickConversationView back chain: editingTitle & previewFile -> filesSheet
    await act(async () => {
      root?.unmount();
    });
    const qRec = makeQuickSession({
      id: 'q-back',
      sourceId: 'q-back',
      title: 'Back Chain',
      status: 'idle',
      files_count: 1,
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub) => {
      if (sub === 'files') {
        return { files: [{ path: 'notes.md', size: 12, mtime: 1 }] };
      }
      if (sub === 'file') {
        return { path: 'notes.md', text: '# Hello', size: 7 };
      }
      return { turns: [] };
    });
    const quickBackRef: { current: (() => boolean) | null } = { current: null };
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-back"
            initialSession={qRec}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
            onRegisterBackHandler={(fn) => {
              quickBackRef.current = fn;
            }}
          />
        </AppProvider>,
      );
    });
    await flush();

    // Enter title editing -> Back exits editingTitle instead of leaving screen
    const titleBtn = container.querySelector('[data-testid="quick-conv-title-btn"]') as HTMLButtonElement;
    await act(async () => {
      titleBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-conv-title-input"]')).toBeTruthy();
    await act(async () => {
      expect(quickBackRef.current?.()).toBe(true);
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-conv-title-input"]')).toBeNull();

    // Open files drawer & open file preview -> Back 1 closes preview, Back 2 closes files drawer
    const filesBtn = container.querySelector('[data-testid="quick-conv-files-btn"]') as HTMLButtonElement;
    await act(async () => {
      filesBtn.click();
    });
    await flush(5);
    const fileRowBtn = container.querySelector('[data-testid="quick-file-row-notes.md"]') as HTMLButtonElement;
    if (fileRowBtn) {
      await act(async () => {
        fileRowBtn.click();
      });
      await flush(5);
      await act(async () => {
        expect(quickBackRef.current?.()).toBe(true);
      });
      await flush();
      // Drawer still open after closing file preview
      expect(container.querySelector('[data-testid="quick-files-sheet"]')).toBeTruthy();
    }
    await act(async () => {
      expect(quickBackRef.current?.()).toBe(true);
    });
    await flush();
    expect(quickBackRef.current?.()).toBe(false);
  });

  // -------------------------------------------------------------------------
  // P2-6: Mobile working vs done visual distinction + idle/unknown alignment
  // -------------------------------------------------------------------------
  it('[P2-6] visually distinguishes working (pulsing halo) from done (static dot) and aligns idle/unknown with active threads', async () => {
    const baseRow = {
      key: 'pm-a',
      name: 'pm-a',
      label: 'Alpha',
      project: 'a',
      repo: '/tmp/a',
      machine: '',
      terminal: null,
      exact: true,
      status: 'working' as const,
      waiting: 0,
      working: 0,
      review: 0,
      archived: null,
      contextTokens: 0,
      compactTokens: 200_000,
      contextLevel: 'normal' as const,
      lastEventAtMs: 0,
      pm: null,
    };

    const doneRow = { ...baseRow, key: 'pm-b', name: 'pm-b', status: 'done' as const };
    const idleWithThreads = { ...baseRow, key: 'pm-c', name: 'pm-c', status: 'idle' as const, working: 2, review: 1 };
    const unknownWithThreads = { ...baseRow, key: 'pm-d', name: 'pm-d', status: 'unknown' as const, working: 1 };

    expect(getMobileProjectDotState(baseRow)).toBe('working');
    expect(getMobileProjectDotClassName('working')).toBe('m-dot-working');
    expect(getMobileProjectDotStyle(baseRow).boxShadow).toBe('0 0 0 3px var(--status-working-bg)');

    expect(getMobileProjectDotState(doneRow)).toBe('done');
    expect(getMobileProjectDotClassName('done')).toBe('');
    expect(getMobileProjectDotStyle(doneRow).boxShadow).toBeUndefined();

    // Active threads do NOT promote idle / unknown PM into solid green working dot
    expect(getMobileProjectDotState(idleWithThreads)).toBe('idle');
    expect(getMobileProjectDotState(unknownWithThreads)).toBe('unknown');

    // Verify rendered DOM attributes in MobileHomeView
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [
        { name: 'pm-work', slug: 'work', project: 'Work', repo: '/tmp/work', status: 'working' },
        { name: 'pm-done', slug: 'done', project: 'Done', repo: '/tmp/done', status: 'done' },
      ],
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

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileHomeView
            hosts={[{ id: 'h1', name: 'Studio', url: 'http://192.168.1.5:7341' }]}
            activeHost={{ id: 'h1', name: 'Studio', url: 'http://192.168.1.5:7341' }}
            connectionStatus="connected"
            onOpenHostSwitcher={() => {}}
            onSelectProject={() => {}}
            onJumpToTriageQuestion={() => {}}
          />
        </AppProvider>,
      );
    });
    await flush();

    const workDot = container.querySelector('[data-testid="mobile-project-dot-pm-work"]') as HTMLElement;
    const doneDot = container.querySelector('[data-testid="mobile-project-dot-pm-done"]') as HTMLElement;
    expect(workDot.dataset.status).toBe('working');
    expect(workDot.dataset.pulse).toBe('true');
    expect(workDot.classList.contains('m-dot-working')).toBe(true);
    expect(doneDot.dataset.status).toBe('done');
    expect(doneDot.dataset.pulse).toBe('false');
    expect(doneDot.classList.contains('m-dot-working')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Review follow-up: Reset sending / uploadingBusy on projectDraftKey switch
  // -------------------------------------------------------------------------
  it('[Review] resets sending and uploadingBusy when switching projects mid-flight', async () => {
    const pmA: PmRecord = { name: 'pm-alpha', slug: 'alpha', project: 'Alpha', repo: '/tmp/alpha', status: 'idle' };
    const pmB: PmRecord = { name: 'pm-beta', slug: 'beta', project: 'Beta', repo: '/tmp/beta', status: 'idle' };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pmA, pmB],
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

    let resolveUploadA!: (val: { path: string; name: string; bytes: number; isImage: boolean }) => void;
    vi.spyOn(mobileHostAdapter, 'uploadBrowserFile').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUploadA = resolve;
        }),
    );

    let resolveSubmitA!: (ok: boolean) => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSubmitA = resolve;
        }),
    );

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileComposer pm={pmA} tasks={[]} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flush();

    // Start in-flight upload on Project A
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [f], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const attachBtnA = container.querySelector('[data-testid="mobile-attach-btn"]') as HTMLElement;
    expect(attachBtnA.getAttribute('aria-disabled')).toBe('true');
    expect(fileInput.disabled).toBe(true);

    // Also start in-flight send on Project A
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setter?.call(textarea, 'Send on A');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtnA = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtnA.click();
    });
    expect(sendBtnA.disabled).toBe(true);

    // Switch to Project B while BOTH upload & send from Project A are still pending!
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileComposer pm={pmB} tasks={[]} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flush();

    // Attach button MUST be unlocked immediately on Project B
    const attachBtnB = container.querySelector('[data-testid="mobile-attach-btn"]') as HTMLElement;
    const fileInputB = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(attachBtnB.getAttribute('aria-disabled')).toBeNull();
    expect(fileInputB.disabled).toBe(false);

    // Typing on Project B MUST enable Send button immediately (not stuck in `sending=true`)
    const textareaB = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setter?.call(textareaB, 'Fresh message on B');
      textareaB.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtnB = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    expect(sendBtnB.disabled).toBe(false);

    // Settle stale Project A promises: must not corrupt Project B draft or buttons
    await act(async () => {
      resolveUploadA({ path: '/tmp/a.txt', name: 'a.txt', bytes: 5, isImage: false });
      resolveSubmitA(false);
    });
    await flush();
    expect(textareaB.value).toBe('Fresh message on B');
    expect(attachBtnB.getAttribute('aria-disabled')).toBeNull();
    expect(fileInputB.disabled).toBe(false);
    expect(sendBtnB.disabled).toBe(false);
  });
});
