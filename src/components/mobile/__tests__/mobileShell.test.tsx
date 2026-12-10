import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcTerminal,
  LedgerEvent,
  PmRecord,
  PmStatePayload,
  TaskRecord,
} from '../../../bridge/types';
import { clearDraft, projectDisplayName } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  classifyPairingError,
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  formatPairingCodeInput,
  MobilePairView,
  MobileShell,
  parseDuduDeepLinkLocal,
  qualifyMobileTerminalAddress,
  resetMobileHostAdapterStore,
  resolveMobilePmDisplayName,
  resolveMobilePmSlug,
  resolveMobileSourceTaskId,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function createMockPm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-orbit',
    slug: 'orbit',
    project: 'orbit',
    repo: '/Users/user/repos/orbit',
    pane: 'hc:t4',
    terminal: 't4',
    status: 'idle',
    kind: 'claude',
    model: 'claude-opus-4-6',
    context_tokens: 68_000,
    compact_tokens: 200_000,
    waiting: 1,
    ...overrides,
  };
}

function createMockTasks(): TaskRecord[] {
  return [
    {
      id: 'auth-flow',
      number: 12,
      pm: 'pm-orbit',
      title: 'Auth token rotation',
      status: 'blocked',
      branch: 'feat/auth-ed25519',
      base: 'main',
      answered: false,
      steps: [
        { title: 'Implement Ed25519 signer @work', done: true },
        { title: 'Review key rotation @review', done: false },
      ],
      options: ['Use Ed25519 keys', 'Keep HMAC-SHA256'],
      option_notes: [
        'Zero shared secret across edge nodes',
        'Minimal migration effort',
      ],
      recommended: true,
      log: [
        {
          at: '2026-11-28 09:02:00',
          by: 'worker-1',
          text: 'status=blocked; Which signing scheme should we use?',
        },
      ],
    },
    {
      id: 'mobile-ui',
      number: 18,
      pm: 'pm-orbit',
      title: 'Touch workbench sheet',
      status: 'in_progress',
      branch: 'feat/mobile-sheet',
      base: 'main',
      latest: 'status=in_progress; Wiring unified diff hunks',
    },
  ];
}

function createMockEvents(): LedgerEvent[] {
  return [
    {
      at: '2026-11-28 09:00:00',
      type: 'user',
      text: 'Kick off #12 and #18 for iOS mobile support.',
      msg_id: 'u-1',
    },
    {
      at: '2026-11-28 09:01:00',
      type: 'pm',
      by: 'hc:t4',
      text: 'Started [Touch workbench sheet](thread:mobile-ui) and checking token signing for #12.',
    },
    {
      at: '2026-11-28 09:01:15',
      type: 'thread',
      task: 'mobile-ui',
      status: 'in_progress',
      title: 'Touch workbench sheet',
      text: 'status=in_progress; Wiring unified diff hunks',
    },
    {
      at: '2026-11-28 09:02:00',
      type: 'thread',
      task: 'auth-flow',
      status: 'blocked',
      title: 'Auth token rotation',
      text: 'status=blocked; Which signing scheme should we use?',
      options: ['Use Ed25519 keys', 'Keep HMAC-SHA256'],
      option_notes: [
        'Zero shared secret across edge nodes',
        'Minimal migration effort',
      ],
      recommended: true,
      recommended_index: 0,
    },
  ];
}

const SAMPLE_UNIFIED_DIFF = [
  'diff --git a/src/auth/signer.ts b/src/auth/signer.ts',
  'index 1111111..2222222 100644',
  '--- a/src/auth/signer.ts',
  '+++ b/src/auth/signer.ts',
  '@@ -10,10 +10,11 @@ export function verifyToken(token: string) {',
  '   const header = parseHeader(token);',
  '   const payload = parsePayload(token);',
  '   const now = Date.now();',
  '   if (payload.exp < now) return false;',
  '   const issuer = payload.iss;',
  '   const audience = payload.aud;',
  '   const keyId = header.kid;',
  '   if (!keyId) return false;',
  '-  return verifyHmac(token, SECRET);',
  '+  const pubKey = resolveEd25519Key(keyId);',
  '+  return verifyEd25519(token, pubKey);',
  ' }',
].join('\n');

describe('MobileShell & iOS Touch Components', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const extBridge = tauriBridge as unknown as Record<string, unknown>;
  const originalPmTokens = extBridge.pmTokens;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
        localStorage.clear();
      }
    } catch {
      /* ignore Node localStorage stub */
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearDraft('pm:pm-orbit');
    clearDraft('pm:vps/pm-orbit');
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
    window.history.replaceState({}, '', '/');
    delete (window as unknown as Record<string, unknown>).__DUDU_INITIAL_DEEP_LINK__;
    delete (window as unknown as Record<string, unknown>).__DUDU_PENDING_DEEP_LINK_SEQ__;
    delete (window as unknown as Record<string, unknown>).__DUDU_DEEP_LINK_ACK_SEQ__;
    vi.restoreAllMocks();

    // Clean any mocked extended bridge methods between tests
    delete extBridge.pairWithGateway;
    delete extBridge.listRemoteHosts;
    delete extBridge.getActiveHostId;
    delete extBridge.setActiveHostId;
    delete extBridge.updateRemoteHost;
    delete extBridge.removeRemoteHost;
    delete extBridge.uploadBrowserFile;
    delete extBridge.getConnectionStatus;
    delete extBridge.onConnectionStatusChange;
    delete extBridge.parseDuduDeepLink;
    if (originalPmTokens !== undefined) {
      extBridge.pmTokens = originalPmTokens;
    } else {
      delete extBridge.pmTokens;
    }

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it('parses dudu:// deep links, formats 8-digit pairing codes, and classifies pairing errors', () => {
    expect(formatPairingCodeInput('12345678')).toBe('1234 5678');
    expect(formatPairingCodeInput('987-654-321')).toBe('9876 5432');

    const pairParsed = parseDuduDeepLinkLocal(
      'dudu://pair?url=https%3A%2F%2Fmac.tailnet.ts.net%3A7341&code=87654321&name=Mac+mini',
    );
    expect(pairParsed).toEqual({
      kind: 'pair',
      url: 'https://mac.tailnet.ts.net:7341',
      code: '87654321',
      name: 'Mac mini',
    });

    const navParsed = parseDuduDeepLinkLocal('dudu://open?project=orbit&thread=auth-flow');
    expect(navParsed).toEqual({
      kind: 'navigate',
      project: 'orbit',
      threadId: 'auth-flow',
      machine: null,
      questionKey: null,
    });

    expect(classifyPairingError(new Error('429 rate_limit locked'), 'zh')).toContain('防爆破锁定');
    expect(classifyPairingError(new Error('410 code expired'), 'zh')).toContain('已过期');
    expect(classifyPairingError(new Error('401 invalid code'), 'zh')).toContain('配对码错误');
  });

  it('shows MobilePairView when unpaired, extracts dudu://pair link, pairs via gateway, and lands on MobileHomeView', async () => {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1h',
          title: 'plain-zsh-shell',
          labels: {},
          argv: ['zsh'],
          cwd: '/Users/user/repos/orbit',
          state: 'live',
          status: null,
          created_ms: 1,
          agent: 'zsh',
        } as unknown as HcTerminal,
      ],
      machines: [],
    });

    const pairedHosts: Array<Record<string, unknown>> = [];
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => pairedHosts);
    mockBridge.getActiveHostId = vi.fn(async () => (pairedHosts[0]?.id as string) ?? null);
    mockBridge.setActiveHostId = vi.fn(async () => {});
    mockBridge.getConnectionStatus = vi.fn(async () =>
      pairedHosts.length > 0 ? 'connected' : 'offline',
    );
    mockBridge.pairWithGateway = vi
      .fn()
      .mockRejectedValueOnce(new Error('401 invalid pairing code'))
      .mockImplementationOnce(async (opts: unknown) => {
        const input = opts as { url: string; code: string; deviceName?: string; name?: string };
        const rec = {
          id: 'host-mac-mini',
          name: input.name || 'Mac mini',
          url: input.url,
          deviceName: input.deviceName || 'iPhone',
          online: true,
        };
        pairedHosts.push(rec);
        return rec;
      });

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi
          .fn()
          .mockResolvedValue(
            'dudu://pair?url=https%3A%2F%2Fmac.tailnet.ts.net%3A7341&code=12345678&name=Mac+mini',
          ),
        writeText: vi.fn().mockResolvedValue(undefined),
      },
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

    // Starts on MobilePairView because `listRemoteHosts` returned [] (and hides spurious offline banner)
    expect(container.querySelector('[data-testid="mobile-pair-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-connection-banner"]')).toBeNull();

    // Tap "一键粘贴配对链接" -> auto-fills URL, formatted `1234 5678` code, and host label
    const pasteBtn = container.querySelector('[data-testid="paste-pair-link-btn"]') as HTMLButtonElement;
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });

    const urlInput = container.querySelector('[data-testid="pair-url-input"]') as HTMLInputElement;
    const codeInput = container.querySelector('[data-testid="pair-code-input"]') as HTMLInputElement;
    const nameInput = container.querySelector('[data-testid="pair-host-name-input"]') as HTMLInputElement;
    expect(urlInput.value).toBe('https://mac.tailnet.ts.net:7341');
    expect(codeInput.value).toBe('1234 5678');
    expect(nameInput.value).toBe('Mac mini');

    // First submit triggers 401 -> displays clear localized error banner
    const submitBtn = container.querySelector('[data-testid="pair-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const errBanner = container.querySelector('[data-testid="pair-error-banner"]');
    expect(errBanner?.textContent).toContain('配对码错误');

    // Second submit succeeds -> transitions to MobileHomeView showing Active Host pill `Mac mini · 在线`
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockBridge.pairWithGateway).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="mobile-home-view"]')).toBeTruthy();
    const hostPill = container.querySelector('[data-testid="active-host-pill"]');
    expect(hostPill?.textContent).toContain('Mac mini');
  });

  it('renders Waiting Triage Deck on MobileHomeView and jumps straight to the Question Card on tap', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac Studio', url: 'https://studio.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    const secondPm = createMockPm({
      name: 'pm-nova',
      slug: 'nova',
      project: 'nova',
      waiting: 0,
      status: 'working',
      context_tokens: 42_000,
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [secondPm, createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events' && args[0] === 'orbit') {
        return { events: createMockEvents(), from: 0, offset: 400, earlier: false };
      }
      return { events: [], files: [] };
    });

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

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

    // Triage deck shows `#12 Auth token rotation` with `去拍板`
    const deck = container.querySelector('[data-testid="waiting-triage-deck"]');
    expect(deck).toBeTruthy();
    const triageCard = container.querySelector(
      '[data-testid="triage-card-auth-flow"]',
    ) as HTMLButtonElement;
    expect(triageCard).toBeTruthy();
    expect(triageCard.textContent).toContain('#12');
    expect(triageCard.textContent).toContain('Auth token rotation');
    expect(triageCard.textContent).toContain('去拍板');

    // Tapping triage card selects `pm-orbit`, enters `conversation`, and scrolls to & highlights Question Card!
    await act(async () => {
      triageCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();
    const qCard = container.querySelector('[data-testid="mobile-question-card-auth-flow"]');
    expect(qCard).toBeTruthy();
    expect(qCard?.textContent).toContain('Use Ed25519 keys');
  });

  it('settles Question Card with vibrate on tap, reverses Enter key to insert newline, and submits on ↑ Send button or Cmd+Enter', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
    mockBridge.uploadBrowserFile = vi.fn(async (file: File) => ({
      path: `/tmp/staged/${file.name}`,
      name: file.name,
      bytes: file.size,
      isImage: true,
    }));

    const vibrateSpy = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: vibrateSpy,
    });

    const liveTerm: HcTerminal = {
      address: 't4',
      cwd: '/Users/user/repos/orbit',
      state: 'live',
      created_ms: Date.now() - 30_000,
      labels: { pm: 'orbit' },
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [liveTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: createMockEvents(), from: 0, offset: 512, earlier: false };
      }
      return { files: [] };
    });

    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"ok":true,"status":"accepted"}', stderr: '' });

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

    // Open `pm-orbit` conversation
    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-orbit"]',
    ) as HTMLButtonElement;
    expect(projCard).toBeTruthy();
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Bell badge initially shows 1 unanswered question
    expect(container.querySelector('[data-testid="mobile-bell-badge"]')?.textContent).toBe('1');

    // 1. Tap Question Card Option A -> vibrates, sends `【Auth token rotation】Use Ed25519 keys`, settles card!
    const optA = container.querySelector(
      '[data-testid="mobile-question-opt-A"]',
    ) as HTMLButtonElement;
    expect(optA).toBeTruthy();

    await act(async () => {
      optA.click();
      await Promise.resolve();
    });

    expect(vibrateSpy).toHaveBeenCalledWith(10);
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const qSendArgs = pmExecSpy.mock.calls[0][0];
    expect(qSendArgs.some((a) => a.includes('【Auth token rotation】Use Ed25519 keys'))).toBe(true);
    expect(container.querySelector('[data-testid="question-status-auth-flow"]')?.textContent).toBe(
      'Answered',
    );
    expect(container.querySelector('[data-testid="mobile-bell-badge"]')).toBeNull();

    // 2. Enter Key Reversal in MobileComposer: plain Enter inserts `\n` and does NOT submit!
    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      setNativeInputValue(textarea, 'First line');
    });
    textarea.setSelectionRange(10, 10);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    // Not submitted on plain Enter, and newline was inserted!
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('First line\n');

    await act(async () => {
      setNativeInputValue(textarea, 'First line\nSecond line');
    });

    // Upload an image via hidden file input (`uploadBrowserFile`)
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement;
    const mockFile = new File(['pngdata'], 'mockup.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [mockFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(mockBridge.uploadBrowserFile).toHaveBeenCalledTimes(1);

    // 3. Tapping circular `↑` Send button submits the multiline message + staged attachment!
    const sendBtn = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(2);
    const manualSendArgs = pmExecSpy.mock.calls[1][0];
    expect(
      manualSendArgs.some(
        (a) => a.includes('First line\nSecond line') && a.includes('/tmp/staged/mockup.png'),
      ),
    ).toBe(true);
    expect(textarea.value).toBe('');
  });

  it('opens MobileWorkbenchSheet, inspects Thread Detail steps & logs, and renders MobileDiffView with single-column hunks', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events') {
        return { events: createMockEvents(), from: 0, offset: 256, earlier: false };
      }
      if (sub === 'log') {
        return {
          entries: [
            {
              n: 1,
              at: '2026-11-28 09:02:00',
              by: 'worker-auth',
              text: 'status=blocked; Ready for Ed25519 decision',
            },
          ],
          earlier: 0,
          total: 1,
        };
      }
      if (sub === 'change') {
        if (args.includes('--format')) throw new Error('unsupported_diff_format');
        if (args.includes('--file')) {
          return SAMPLE_UNIFIED_DIFF;
        }
        return {
          state: 'ok',
          branch: 'feat/auth-ed25519',
          base: 'main',
          insertions: 2,
          deletions: 1,
          uncommitted: 0,
          commits: [
            {
              hash: 'a1b2c3d4e5f6',
              short: 'a1b2c3d',
              subject: 'Switch token verifier to Ed25519',
              insertions: 2,
              deletions: 1,
            },
          ],
          files: [
            {
              path: 'src/auth/signer.ts',
              status: 'M',
              insertions: 2,
              deletions: 1,
            },
          ],
        };
      }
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

    // Enter conversation via `dudu:deep-link` window event directly to `orbit`!
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('dudu:deep-link', {
          detail: 'dudu://open?project=orbit',
        }),
      );
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    // Tap `◫` Workbench button -> opens MobileWorkbenchSheet at `58dvh` half-detent
    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
    });

    const sheetSurface = container.querySelector(
      '[data-testid="workbench-sheet-surface"]',
    ) as HTMLDivElement;
    expect(sheetSurface).toBeTruthy();
    expect(sheetSurface.dataset.detent).toBe('half');
    expect(sheetSurface.textContent).toContain('#12');
    expect(sheetSurface.textContent).toContain('Auth token rotation');

    // Tap thread `#12` -> expands to `full` (`92dvh`) and renders Thread Detail + steps + log
    const threadRow = container.querySelector(
      '[data-testid="sheet-thread-row-auth-flow"]',
    ) as HTMLButtonElement;
    expect(threadRow).toBeTruthy();

    await act(async () => {
      threadRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sheetSurface.dataset.detent).toBe('full');
    const detail = container.querySelector('[data-testid="mobile-thread-detail"]');
    expect(detail).toBeTruthy();
    expect(detail?.textContent).toContain('feat/auth-ed25519');
    expect(detail?.textContent).toContain('1/2');
    expect(detail?.textContent).toContain('Implement Ed25519 signer');

    // Conversation (`对话`) is on the left and active by default for a started thread; switch to Log (`记录`) to inspect log entries
    const mobileSubTabs = Array.from(
      detail!.querySelectorAll('button[role="tab"][data-testid^="mobile-thread-subtab-"]'),
    ) as HTMLButtonElement[];
    expect(mobileSubTabs.map((b) => b.dataset.testid)).toEqual([
      'mobile-thread-subtab-session',
      'mobile-thread-subtab-log',
    ]);
    expect(mobileSubTabs[0].getAttribute('aria-selected')).toBe('true');
    expect(mobileSubTabs[1].getAttribute('aria-selected')).toBe('false');

    await act(async () => {
      mobileSubTabs[1].click();
      await Promise.resolve();
    });
    expect(detail?.textContent).toContain('Ready for Ed25519 decision');

    // Tap `[查看改动 Diff]` -> opens MobileDiffView with file chip, collapsible context slice, and diff lines!
    const openDiffBtn = container.querySelector(
      '[data-testid="mobile-open-diff-btn"]',
    ) as HTMLButtonElement;
    expect(openDiffBtn).toBeTruthy();

    await act(async () => {
      openDiffBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const diffView = container.querySelector('[data-testid="mobile-diff-view"]');
    expect(diffView).toBeTruthy();
    expect(diffView?.textContent).toContain('main...feat/auth-ed25519');
    expect(diffView?.textContent).toContain('signer.ts');
    expect(diffView?.textContent).toContain('resolveEd25519Key');
    expect(diffView?.textContent).toContain('verifyHmac');

    // Long 8-line unchanged context block automatically collapsed -> tap to expand!
    const expandCtxBtn = container.querySelector(
      '[data-testid="expand-ctx-hunk-0::ctx-0"]',
    ) as HTMLButtonElement;
    expect(expandCtxBtn).toBeTruthy();

    await act(async () => {
      expandCtxBtn.click();
    });
    expect(diffView?.textContent).toContain('const issuer = payload.iss;');
  });

  it('hides brief reconnects and shows the banner for a sustained interruption', async () => {
    vi.useFakeTimers();
    try {
      const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
      mockBridge.listRemoteHosts = vi.fn(async () => [
        { id: 'host-a', name: 'host-a', url: 'https://host-a.example' },
      ]);
      mockBridge.getActiveHostId = vi.fn(async () => 'host-a');
      mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
      const listeners = new Set<(status: unknown) => void>();
      mockBridge.onConnectionStatusChange = vi.fn(cb => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      });
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/state', lang: 'en', pms: [], tasks: [], events: [],
      });
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
      await act(async () => {
        root = createRoot(container);
        root.render(<AppProvider><MobileShell /></AppProvider>);
      });
      const changeStatus = (status: string) => act(async () => {
        for (const cb of listeners) cb(status);
      });
      const banner = () => container.querySelector('[data-testid="mobile-connection-banner"]');
      await changeStatus('reconnecting');
      act(() => { vi.advanceTimersByTime(800); });
      expect(banner()).toBeNull();
      await changeStatus('connected');
      act(() => { vi.advanceTimersByTime(1500); });
      expect(banner()).toBeNull();
      await changeStatus('reconnecting');
      act(() => { vi.advanceTimersByTime(1499); });
      expect(banner()).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(banner()?.textContent).toContain('Reconnecting');
      await changeStatus('polling');
      expect(banner()).toBeNull();
      await changeStatus('reconnecting');
      act(() => { vi.advanceTimersByTime(1_500); });
      expect(banner()?.textContent).toContain('Reconnecting');
      await changeStatus('connected');
      expect(banner()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows PM CLI blocked quick-key strip calling hcKeys and connection banner on offline status', async () => {
    const statusSubscribers = new Set<(payload: unknown) => void>();
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    const activeHost = { id: 'host-b', name: 'Host B', baseUrl: 'https://host-b.example' };
    mockBridge.listRemoteHosts = vi.fn(() => [
      { id: 'host-a', name: 'Host A', baseUrl: 'https://host-a.example' },
      activeHost,
    ]);
    mockBridge.getActiveHostId = vi.fn(() => activeHost.id);
    mockBridge.getConnectionStatus = vi.fn(() => 'offline');
    mockBridge.onConnectionStatusChange = vi.fn((cb) => {
      statusSubscribers.add(cb);
      return () => {
        statusSubscribers.delete(cb);
      };
    });

    const blockedTerm: HcTerminal = {
      address: 't7',
      cwd: '/Users/user/repos/orbit',
      state: 'live',
      created_ms: Date.now() - 10_000,
      labels: { pm: 'orbit' },
      argv: ['claude'],
      status: { state: 'blocked', app: 'claude', kind: 'permission' },
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm({ status: 'blocked', waiting: 0 })],
      tasks: [],
      events: createMockEvents().slice(0, 2),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [blockedTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: createMockEvents().slice(0, 2),
      from: 0,
      offset: 64,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({
      text: 'Allow bash command?\n1. Yes\n2. No',
      complete: true,
      how: 'screen',
      why: null,
    });
    const hcKeysSpy = vi
      .spyOn(tauriBridge, 'hcKeys')
      .mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });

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

    // Offline connection banner renders with Retry button
    const connBanner = container.querySelector('[data-testid="mobile-connection-banner"]');
    expect(connBanner).toBeTruthy();
    expect(container.querySelector('[data-testid="connection-banner-retry-btn"]')).toBeTruthy();

    // Open conversation -> PM CLI blocked strip renders with 40px touch pills
    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-orbit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const strip = container.querySelector('[data-testid="mobile-pm-blocked-strip"]');
    expect(strip?.querySelector('section[aria-label]')).toBeNull();
    const allowPill = container.querySelector(
      '[data-testid="mobile-quick-key-allow-enter"]',
    ) as HTMLButtonElement;
    expect(allowPill).toBeTruthy();

    await act(async () => {
      allowPill.click();
      await Promise.resolve();
    });

    expect(hcKeysSpy).toHaveBeenCalledWith('t7', ['enter']);

    // Keep the conversation until the user opens the prefilled repair form.
    await act(async () => {
      for (const cb of [...statusSubscribers]) {
        cb('unauthorized');
      }
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="mobile-conversation-scroll"]')).toBeTruthy();
    const repair = container.querySelector<HTMLButtonElement>('[data-testid="connection-banner-repair-btn"]')!;
    await act(async () => repair.click());
    expect(container.querySelector<HTMLInputElement>('[data-testid="pair-url-input"]')?.value).toBe(activeHost.baseUrl);
    expect(container.querySelector('[data-testid="mobile-pair-view"]')).toBeTruthy();
  });

  it('auto-prefills Safari web fallback ?mobile=1&pair=12345678, strips ?pair=, and avoids double safe-area insets on keyboard open', async () => {
    window.history.replaceState({}, '', '/?mobile=1&pair=12345678');

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => []);
    mockBridge.getActiveHostId = vi.fn(async () => null);
    mockBridge.getConnectionStatus = vi.fn(async () => 'unpaired');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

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

    // ?pair=12345678 stripped from window.location.search while preserving ?mobile=1
    expect(window.location.search).toBe('?mobile=1');
    expect(container.querySelector('[data-testid="mobile-pair-view"]')).toBeTruthy();

    const urlInput = container.querySelector('[data-testid="pair-url-input"]') as HTMLInputElement;
    const codeInput = container.querySelector('[data-testid="pair-code-input"]') as HTMLInputElement;
    expect(urlInput.value).toBe(window.location.origin);
    expect(codeInput.value).toBe('1234 5678');

    // Verify safe-area-inset-top is applied ONCE on sticky header, NOT on mobile-shell container
    const shellEl = container.querySelector('[data-testid="mobile-shell"]') as HTMLDivElement;
    const pairHeader = container.querySelector('[data-testid="mobile-pair-header"]') as HTMLElement;
    expect(shellEl.style.paddingTop).toBe('');
    expect(shellEl.style.paddingBottom).toBe('');
    expect(pairHeader.style.paddingTop).toContain('--mobile-header-safe-top');
  });

  it('handles remote hc machine (vps/pm-orbit, vps/orbit-12) deep link, event/log/diff queries, Question Card hcSend to vps/t3, Worker nudge, and photo upload with { machine: vps, terminal: vps/t3 }', async () => {
    // Unit-verify helper edge cases first
    expect(
      resolveMobilePmSlug({ machine: 'vps', name: 'vps/pm-orbit', sourceName: 'pm-orbit' }),
    ).toBe('orbit');
    expect(resolveMobilePmSlug({ machine: 'vps', name: 'vps/pm-orbit' })).toBe('orbit');
    expect(
      resolveMobileSourceTaskId({ id: 'vps/orbit-12', sourceId: 'orbit-12', machine: 'vps' }),
    ).toBe('orbit-12');
    expect(resolveMobileSourceTaskId(null, 'vps/orbit-12', 'vps')).toBe('orbit-12');
    expect(qualifyMobileTerminalAddress('vps', 't3')).toBe('vps/t3');
    expect(qualifyMobileTerminalAddress('vps', 'vps/vps/t3')).toBe('vps/t3');

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-gw', name: 'Mac Gateway', url: 'https://gw.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-gw');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
    const uploadSpy = vi.fn(async (file: File) => ({
      path: `/home/dev/orbit/.hc/uploads/${file.name}`,
      name: file.name,
      bytes: file.size,
      isImage: true,
    }));
    mockBridge.uploadBrowserFile = uploadSpy;

    // Local host has no projects; remote SSH machine `vps` has `pm-orbit` & `orbit-12`
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu-test-host',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      vps: {
        home: '/home/dev/.dudu',
        lang: 'en',
        pms: [
          {
            name: 'pm-orbit',
            repo: '/home/dev/orbit',
            pane: 'hc:t3',
            terminal: 't3',
            status: 'idle',
            kind: 'claude',
            model: 'claude-opus-4-6',
            waiting: 1,
          },
        ],
        tasks: [
          {
            id: 'orbit-12',
            number: 12,
            pm: 'pm-orbit',
            title: 'VPS SSH key rotation',
            status: 'blocked',
            branch: 'feat/vps-keys',
            base: 'main',
            pane: 'hc:t9',
            terminal: 't9',
            answered: false,
            options: ['Rotate Ed25519 now', 'Defer until maintenance'],
            recommended: true,
          },
        ],
        events: [],
      },
    });

    const vpsPmTerm: HcTerminal = {
      address: 'vps/t3',
      cwd: '/home/dev/orbit',
      state: 'live',
      created_ms: Date.now() - 60_000,
      labels: { pm: 'orbit' },
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
    };
    const vpsWorkerTerm: HcTerminal = {
      address: 'vps/t9',
      cwd: '/home/dev/orbit',
      state: 'live',
      created_ms: Date.now() - 30_000,
      labels: { task: 'orbit-12' },
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
    };
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [vpsPmTerm, vpsWorkerTerm],
      machines: [
        {
          name: 'vps',
          target: 'dev@vps',
          id: 'm-vps',
          host: 'vps',
          version: '0.3.0',
          state: 'connected',
        },
      ],
    });

    const remoteEvents: LedgerEvent[] = [
      {
        at: '2026-11-28 10:00:00',
        type: 'pm',
        by: 'hc:t3',
        text: 'Checking VPS SSH host keys for #12.',
      },
      {
        at: '2026-11-28 10:01:00',
        type: 'thread',
        task: 'orbit-12',
        status: 'blocked',
        title: 'VPS SSH key rotation',
        text: 'status=blocked; Ready to rotate keys on vps?',
        options: ['Rotate Ed25519 now', 'Defer until maintenance'],
        recommended: true,
        recommended_index: 0,
      },
    ];

    const querySpy = vi
      .spyOn(tauriBridge, 'pmProjectQuery')
      .mockImplementation(async (sub, args = [], machine) => {
        if (sub === 'events') {
          expect(args[0]).toBe('orbit');
          expect(machine).toBe('vps');
          return { events: remoteEvents, from: 0, offset: 200, earlier: false };
        }
        if (sub === 'log') {
          expect(args[0]).toBe('orbit-12');
          expect(machine).toBe('vps');
          return {
            entries: [
              { n: 1, at: '2026-11-28 10:01:00', by: 'worker-vps', text: 'Waiting on VPS confirmation' },
            ],
          };
        }
        if (sub === 'change') {
          if (args.includes('--format')) throw new Error('unsupported_diff_format');
          expect(args[0]).toBe('orbit');
          expect(args[1]).toBe('orbit-12');
          expect(machine).toBe('vps');
          return {
            state: 'ok',
            branch: 'feat/vps-keys',
            base: 'main',
            insertions: 2,
            deletions: 1,
            files: [{ path: 'src/auth/signer.ts', status: 'M', insertions: 2, deletions: 1, hunks: [] }],
          };
        }
        return { files: [] };
      });

    // Force `pmExec` to return non-zero so `deliverOutgoing` exercises `hcSend` fallback to `vps/t3`!
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'pm send unavailable, fallback to hcSend',
    });
    const hcSendSpy = vi
      .spyOn(tauriBridge, 'hcSend')
      .mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });

    // Simulate cold-launch native iOS `dudu://p/orbit?machine=vps&thread=orbit-12`
    (window as unknown as Record<string, unknown>).__DUDU_INITIAL_DEEP_LINK__ =
      'dudu://p/orbit?machine=vps&thread=orbit-12';
    (window as unknown as Record<string, unknown>).__DUDU_PENDING_DEEP_LINK_SEQ__ = 7;

    // Mock visualViewport to also verify soft-keyboard safe-area toggling
    const vvListeners = new Map<string, Set<() => void>>();
    const mockVv = {
      height: window.innerHeight,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: mockVv,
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
      await Promise.resolve();
    });

    // Deep link acknowledged & navigated to `vps/pm-orbit` conversation + opened `orbit-12` Thread Sheet!
    expect((window as unknown as Record<string, unknown>).__DUDU_DEEP_LINK_ACK_SEQ__).toBe(7);
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();
    expect(querySpy).toHaveBeenCalledWith('events', ['orbit', '--limit', expect.any(String)], 'vps');
    expect(querySpy).toHaveBeenCalledWith('log', ['orbit-12', '--limit', '50'], 'vps');

    // Direct Worker Message Input inside Thread Detail sends straight to `vps/t9`
    const workerInput = container.querySelector(
      '[data-testid="mobile-worker-input"]',
    ) as HTMLTextAreaElement;
    const workerSendBtn = container.querySelector(
      '[data-testid="mobile-worker-send-btn"]',
    ) as HTMLButtonElement;
    expect(workerInput).toBeTruthy();
    expect(workerSendBtn).toBeTruthy();
    const sheet = container.querySelector<HTMLElement>('[data-testid="mobile-workbench-sheet"]')!;
    await act(async () => {
      workerInput.focus();
      mockVv.height = window.innerHeight - 280;
      for (const fn of vvListeners.get('resize') ?? []) fn();
      setNativeInputValue(workerInput, 'one\ntwo');
    });
    expect(sheet.style.bottom).toBe('280px');
    expect(sheet.querySelector<HTMLElement>('[data-testid="workbench-sheet-surface"]')?.style.paddingBottom).toBe('8px');
    await act(async () => {
      workerInput.blur();
      mockVv.height = window.innerHeight;
      for (const fn of vvListeners.get('resize') ?? []) fn();
    });


    await act(async () => {
      setNativeInputValue(workerInput, 'Check /etc/ssh/sshd_config first');
    });
    await act(async () => {
      workerSendBtn.click();
      await Promise.resolve();
    });
    expect(hcSendSpy).toHaveBeenCalledWith('vps/t9', 'Check /etc/ssh/sshd_config first');

    // Open Diff inside Thread Sheet -> queries `change` with un-namespaced `['orbit', 'orbit-12']` & `'vps'`
    const openDiffBtn = container.querySelector(
      '[data-testid="mobile-open-diff-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      openDiffBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(querySpy).toHaveBeenCalledWith('change', ['orbit', 'orbit-12'], 'vps');

    // Close bottom sheet
    const closeSheetBtn = container.querySelector(
      '[data-testid="workbench-close-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      closeSheetBtn.click();
      await Promise.resolve();
    });

    // Tap Question Card Option A -> `hcSend` sends to `vps/t3` (never `vps/vps/t3`!)
    const qOptA = container.querySelector(
      '[data-testid="mobile-question-opt-A"]',
    ) as HTMLButtonElement;
    expect(qOptA).toBeTruthy();
    await act(async () => {
      qOptA.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hcSendSpy).toHaveBeenCalledWith(
      'vps/t3',
      '【VPS SSH key rotation】Rotate Ed25519 now',
    );

    // Verify MobileComposer safe-area-inset-bottom toggles cleanly when soft keyboard opens (`keyboardOffset > 40`)
    const composerEl = container.querySelector('[data-testid="mobile-composer"]') as HTMLDivElement;
    expect(composerEl.dataset.keyboardOpen).toBe('false');
    expect(composerEl.style.padding).toContain('env(safe-area-inset-bottom');

    await act(async () => {
      mockVv.height = window.innerHeight - 310;
      for (const fn of vvListeners.get('resize') ?? []) fn();
    });
    expect(composerEl.dataset.keyboardOpen).toBe('true');
    expect(composerEl.style.padding).not.toContain('env(safe-area-inset-bottom');

    // Upload a photo on remote `vps` project -> passes `{ projectSlug: 'orbit', machine: 'vps', terminal: 'vps/t3' }`
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement;
    const cameraPhoto = new File(['jpg-bytes'], 'whiteboard.jpg', { type: 'image/jpeg' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [cameraPhoto],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    expect(uploadSpy).toHaveBeenCalledWith(cameraPhoto, {
      projectSlug: 'orbit',
      destDir: '/Users/user/.dudu-test-host/tmp/attachments',
      machine: 'vps',
      terminal: 'vps/t3',
    });
  });

  it('opens MobileTokensSheet from Inbox pulse pill and Conversation chart button, switches range/metric/dim, inspects chart bars, and never renders cache_savings_usd (省 $)', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Herdr-Mac', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    const mockTokensPayload = {
      scan_ms: 18,
      projects: {
        __all__: {
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 4_820_000,
                input_tokens: 312_000,
                output_tokens: 86_000,
                cache_read_tokens: 4_422_000,
                cache_write_tokens: 0,
                prompt_tokens: 4_734_000,
                requests: 418,
                errors: 0,
                tasks: 6,
                sessions: 9,
                cost_usd: 6.42,
                cache_savings_usd: 28.9,
                cache_hit_rate: 0.934,
                pm_tokens: 640_000,
                pm_cost_usd: 0.94,
                pm_requests: 57,
                pm_sessions: 2,
                by_agent_hit_rate: { claude: 0.95, codex: 0.88 },
              },
              pm: {
                total_tokens: 640_000,
                cost_usd: 0.94,
                requests: 57,
                share: 0.132,
              },
              buckets: [
                {
                  key: '10:00',
                  label: '10:00',
                  total_tokens: 690_000,
                  cost_usd: 0.91,
                  requests: 61,
                  by_agent_tokens: { claude: 520_000, codex: 170_000 },
                  by_agent_cost: { claude: 0.69, codex: 0.22 },
                  by_agent_requests: { claude: 45, codex: 16 },
                },
                {
                  key: '14:00',
                  label: '14:00',
                  total_tokens: 890_000,
                  cost_usd: 1.18,
                  requests: 76,
                  by_agent_tokens: { claude: 740_000, codex: 150_000 },
                  by_agent_cost: { claude: 0.98, codex: 0.2 },
                  by_agent_requests: { claude: 60, codex: 16 },
                },
              ],
              by_task: [
                {
                  id: 'mobile-ui',
                  number: 18,
                  pm: 'pm-orbit',
                  title: 'Touch workbench sheet',
                  requests: 142,
                  total_tokens: 1_840_000,
                  work_tokens: 1_440_000,
                  review_tokens: 400_000,
                  cost_usd: 2.46,
                  share: 0.38,
                  models: ['claude-opus-4-6'],
                  agents: ['claude'],
                },
                {
                  id: 'pm:pm-orbit',
                  role: 'pm',
                  pm: 'pm-orbit',
                  title: 'orbit 协调者会话',
                  requests: 57,
                  total_tokens: 640_000,
                  input_tokens: 92_000,
                  output_tokens: 31_000,
                  cache_read_tokens: 517_000,
                  cost_usd: 0.94,
                  share: 0.132,
                  models: ['claude-opus-4-6'],
                  agents: ['claude'],
                },
              ],
              by_model: [
                {
                  model: 'claude-opus-4-6',
                  agent: 'claude',
                  requests: 238,
                  total_tokens: 3_000_000,
                  input_tokens: 180_000,
                  output_tokens: 52_000,
                  cache_read_tokens: 2_768_000,
                  cache_write_tokens: 164_000,
                  cache_write_available: true,
                  cache_hit_rate: 0.94,
                  cost_usd: 4.04,
                },
              ],
              by_agent: [
                {
                  agent: 'claude',
                  label: 'Claude Code',
                  requests: 295,
                  errors: 0,
                  sessions: 5,
                  tasks: 3,
                  total_tokens: 3_640_000,
                  input_tokens: 214_000,
                  output_tokens: 62_000,
                  cache_read_tokens: 3_364_000,
                  cache_write_tokens: 164_000,
                  cache_write_available: true,
                  cache_hit_rate: 0.946,
                  cost_usd: 4.98,
                  pm_tokens: 640_000,
                  pm_cost_usd: 0.94,
                  pm_requests: 57,
                  pm_sessions: 2,
                },
                {
                  agent: 'pi',
                  label: 'pi Agent',
                  requests: 0,
                  errors: 0,
                  sessions: 0,
                  tasks: 0,
                  total_tokens: 0,
                  input_tokens: 0,
                  output_tokens: 0,
                  cache_read_tokens: 0,
                  cache_write_tokens: 0,
                  cache_write_available: true,
                  cache_hit_rate: 0,
                  cost_usd: 0,
                  pm_tokens: 0,
                  pm_cost_usd: 0,
                  pm_requests: 0,
                  pm_sessions: 0,
                },
              ],
            },
            '7d': {
              range: '7d',
              bucket_mode: 'day',
              kpi: {
                total_tokens: 28_600_000,
                input_tokens: 1_680_000,
                output_tokens: 510_000,
                cache_read_tokens: 26_410_000,
                cache_write_tokens: 0,
                prompt_tokens: 28_090_000,
                requests: 2490,
                errors: 0,
                tasks: 19,
                sessions: 31,
                cost_usd: 38.15,
                cache_savings_usd: 174.2,
                cache_hit_rate: 0.941,
                pm_tokens: 3_380_000,
                pm_cost_usd: 4.62,
                pm_requests: 210,
                pm_sessions: 8,
              },
              pm: {
                total_tokens: 3_380_000,
                cost_usd: 4.62,
                requests: 210,
                share: 0.118,
              },
              buckets: [
                {
                  key: '11/26',
                  label: '11/26',
                  total_tokens: 5_700_000,
                  cost_usd: 7.64,
                  requests: 496,
                  by_agent_tokens: { claude: 5_700_000 },
                  by_agent_cost: { claude: 7.64 },
                  by_agent_requests: { claude: 496 },
                },
              ],
              by_task: [],
              by_model: [],
              by_agent: [],
            },
          },
        },
        orbit: {
          pm_name: 'pm-orbit',
          project: 'orbit',
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 3_640_000,
                input_tokens: 214_000,
                output_tokens: 62_000,
                cache_read_tokens: 3_364_000,
                cache_write_tokens: 0,
                prompt_tokens: 3_578_000,
                requests: 295,
                errors: 0,
                tasks: 2,
                sessions: 4,
                cost_usd: 4.98,
                cache_savings_usd: 22.4,
                cache_hit_rate: 0.946,
                pm_tokens: 640_000,
                pm_cost_usd: 0.94,
                pm_requests: 57,
                pm_sessions: 2,
              },
              pm: {
                total_tokens: 640_000,
                cost_usd: 0.94,
                requests: 57,
                share: 0.175,
              },
              buckets: [],
              by_task: [],
              by_model: [],
              by_agent: [],
            },
          },
        },
      },
    };

    extBridge.pmTokens = vi.fn(async () => mockTokensPayload);

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: createMockEvents(), from: 0, offset: 400, earlier: false };
      }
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
      await Promise.resolve();
    });

    const shellEl = container.querySelector('[data-testid="mobile-shell"]') as HTMLDivElement;
    expect(shellEl.dataset.hasSheet).toBe('false');

    // Inbox top-right Today Token Pulse pill leads with estimated cost `$6.42` + weighted effective `1.2M 有效`
    const pulsePill = container.querySelector(
      '[data-testid="mobile-token-pulse-pill"]',
    ) as HTMLButtonElement;
    expect(pulsePill).toBeTruthy();
    expect(pulsePill.textContent).toContain('$6.42');
    expect(pulsePill.textContent).toContain('1.2M 有效');

    // Open MobileTokensSheet from Inbox pulse pill
    await act(async () => {
      pulsePill.click();
      await Promise.resolve();
    });

    const tokensSheet = container.querySelector('[data-testid="mobile-tokens-sheet"]') as HTMLElement;
    expect(tokensSheet).toBeTruthy();
    expect(shellEl.dataset.hasSheet).toBe('true');

    // Hero leads with estimated cost `$6.42` + weighted effective `1.2M 有效`, with raw `4.8M` & I/O as secondary breakdown
    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$6.42');
    expect(container.querySelector('[data-testid="tokens-hero-secondary"]')?.textContent).toContain('1.2M 有效');
    expect(container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent).toContain('原始 4.8M');
    expect(container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent).toContain('未缓存 312.0K');
    expect(container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent).toContain('读缓 4.4M');
    expect(container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent).toContain('输出 86.0K');

    // Strictly ZERO `省 $` / `Saved $` / `28.90` (`cache_savings_usd`) or `芯片` anywhere!
    expect(tokensSheet.textContent).toContain('API 折算');
    expect(tokensSheet.textContent).not.toContain('省 $');
    expect(tokensSheet.textContent).not.toContain('Saved $');
    expect(tokensSheet.textContent).not.toContain('28.90');
    expect(tokensSheet.textContent).not.toContain('芯片');

    // Tap chart bar `14:00` -> inspects bucket in hero readout (`$1.18`) + reveals reset button + raw `890.0K` in caption
    const peakBar = container.querySelector('[data-testid="tokens-bar-14:00"]') as HTMLButtonElement;
    expect(peakBar).toBeTruthy();
    await act(async () => {
      peakBar.click();
    });
    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$1.18');
    expect(container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent).toContain('原始 890.0K');
    expect(container.querySelector('[data-testid="tokens-reset-bar-btn"]')).toBeTruthy();

    // Switch metric `cost -> tokens` (weighted effective tokens `217.7K` on inspected bar)
    const weightedMetricBtn = container.querySelector(
      '[data-testid="tokens-metric-tokens"]',
    ) as HTMLButtonElement;
    await act(async () => {
      weightedMetricBtn.click();
    });
    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('217.7K');

    // Switch metric back to `cost` (`$1.18` on inspected bar)
    const costMetricBtn = container.querySelector(
      '[data-testid="tokens-metric-cost"]',
    ) as HTMLButtonElement;
    await act(async () => {
      costMetricBtn.click();
    });
    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$1.18');

    // Switch breakdown dimensions `task -> model -> agent`
    await act(async () => {
      (container.querySelector('[data-testid="tokens-dim-model"]') as HTMLButtonElement).click();
    });
    expect(tokensSheet.textContent).toContain('claude-opus-4-6');
    expect(tokensSheet.textContent).toContain('写缓 164.0K');

    await act(async () => {
      (container.querySelector('[data-testid="tokens-dim-agent"]') as HTMLButtonElement).click();
    });
    expect(tokensSheet.textContent).toContain('Claude Code');
    expect(tokensSheet.textContent).toContain('适配器就绪');

    // Switch range `today -> 7d` (resets selected bar, shows `$38.15` and still zero `省 $`!)
    await act(async () => {
      (container.querySelector('[data-testid="tokens-range-7d"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$38.15');
    expect(tokensSheet.textContent).not.toContain('省 $');
    expect(tokensSheet.textContent).not.toContain('174.20');

    // Close sheet -> enter Conversation -> open project-scoped MobileTokensSheet via `mobile-tokens-btn`
    await act(async () => {
      (container.querySelector('[data-testid="tokens-sheet-close"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mobile-tokens-sheet"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-project-card-pm-orbit"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    const convTokensBtn = container.querySelector(
      '[data-testid="mobile-tokens-btn"]',
    ) as HTMLButtonElement;
    expect(convTokensBtn).toBeTruthy();
    await act(async () => {
      convTokensBtn.click();
      await Promise.resolve();
    });

    const scopedToggle = container.querySelector('[data-testid="tokens-scope-toggle"]');
    expect(scopedToggle?.textContent).toContain('项目: orbit');
  });

  it('toggles Light (paper) & Dark (graphite) cleanly via MobileProjectInfoSheet and supports Inbox filter pills & 1-tap inline quick-settle', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Herdr-Mac', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    const localOrbit = createMockPm();
    const runningDudu = createMockPm({
      name: 'pm-dudu',
      slug: 'dudu',
      project: 'dudu',
      status: 'working',
      waiting: 0,
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [localOrbit, runningDudu],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [
          createMockPm({
            name: 'pm-i18n',
            slug: '08-i18n',
            project: '08-i18n',
            status: 'idle',
            waiting: 0,
            context_tokens: 316_000,
          }),
        ],
        tasks: [],
        events: [],
      },
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"ok":true,"status":"accepted"}', stderr: '' });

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
      await Promise.resolve();
    });

    const shellEl = container.querySelector('[data-testid="mobile-shell"]') as HTMLDivElement;
    expect(shellEl.dataset.theme).toBe('graphite');

    // Open MobileProjectInfoSheet via brand orb -> toggle Dark (`graphite`) <-> Light (`paper`)
    const brandOrb = container.querySelector('[data-testid="mobile-brand-orb"]') as HTMLButtonElement;
    expect(brandOrb).toBeTruthy();
    await act(async () => {
      brandOrb.click();
    });

    expect(container.querySelector('[data-testid="mobile-project-info-sheet"]')).toBeTruthy();
    expect(shellEl.dataset.hasSheet).toBe('true');

    const themeBtn = container.querySelector(
      '[data-testid="mobile-theme-toggle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      themeBtn.click();
    });
    expect(shellEl.dataset.theme).toBe('paper');

    await act(async () => {
      themeBtn.click();
    });
    expect(shellEl.dataset.theme).toBe('graphite');

    // Close info sheet
    await act(async () => {
      (container.querySelector('[data-testid="info-sheet-close"]') as HTMLButtonElement).click();
    });
    expect(shellEl.dataset.hasSheet).toBe('false');

    // Verify Inbox Whisper Filter Pills (`待拍板`, `执行中`, `远端`, `全部`)
    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-ssh"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mobile-project-card-dev/pm-i18n"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-project-card-pm-orbit"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-work"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mobile-project-card-pm-dudu"]')).toBeTruthy();

    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-wait"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mobile-project-card-pm-orbit"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-project-card-pm-dudu"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-all"]') as HTMLButtonElement).click();
    });

    // 1-tap inline quick-settle on Inbox Decision Card settles without leaving Home!
    const quickOpt0 = container.querySelector(
      '[data-testid="inbox-quick-opt-auth-flow-0"]',
    ) as HTMLButtonElement;
    expect(quickOpt0).toBeTruthy();
    expect(quickOpt0.textContent).toContain('Use Ed25519 keys');
    expect(quickOpt0.textContent).toContain('推荐');

    await act(async () => {
      quickOpt0.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sendArgs = pmExecSpy.mock.calls[0][0];
    expect(sendArgs.some((a) => a.includes('【Auth token rotation】Use Ed25519 keys'))).toBe(true);
    expect(container.querySelector('[data-testid="mobile-home-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="triage-settled-auth-flow"]')?.textContent).toContain(
      '已拍板：Use Ed25519 keys',
    );
  });

  it('discovers LAN hosts via Bonjour, triggers native QR scanner, and auto-falls back from unreachable Tailscale IP to LAN IP', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => []);
    mockBridge.getActiveHostId = vi.fn(async () => null);
    mockBridge.getConnectionStatus = vi.fn(async () => 'unpaired');

    const postMessageSpy = vi.fn();
    const winAny = window as unknown as Record<string, unknown>;
    winAny.webkit = {
      messageHandlers: {
        duduDiscovery: { postMessage: postMessageSpy },
      },
    };
    winAny.__DUDU_BONJOUR_HOSTS__ = [
      {
        name: 'Mac Studio',
        hostName: 'Mac-Studio.local',
        ipv4: '192.0.2.160',
        port: 7341,
      },
    ];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === 'http://192.0.2.160:7341/api/v1/health') {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'dudu-gateway',
            version: '0.1.0',
            hostName: 'Mac Studio',
            mdnsHost: 'Mac-Studio.local',
            port: 7341,
            paired: false,
          }),
          { status: 200 },
        );
      }
      throw new TypeError('Load failed');
    }) as unknown as typeof fetch;

    const pairSpy = vi.fn(async (url: string, code: string) => {
      if (url.includes('100.64.20.83')) {
        throw new TypeError('Load failed');
      }
      return {
        id: 'host_lan_studio',
        name: 'Mac Studio',
        baseUrl: url,
        token: `tok_${code}`,
        pairedAt: new Date().toISOString(),
      };
    });
    mockBridge.pairWithGateway = pairSpy as unknown as ExtendedMobileBridge['pairWithGateway'];

    try {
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
        await Promise.resolve();
      });

      // Discovered Mac Studio row is rendered with `[配对]` pill!
      const discRow = container.querySelector(
        '[data-testid="discovered-host-Mac Studio"]',
      ) as HTMLElement;
      expect(discRow).toBeTruthy();
      expect(discRow.textContent).toContain('Mac Studio');
      expect(discRow.textContent).toContain('Mac-Studio.local · 192.0.2.160:7341');

      // Tap `扫码配对` -> posts `'scanQr'` to native WKScriptMessageHandler
      const scanBtn = container.querySelector(
        '[data-testid="scan-qr-pair-btn"]',
      ) as HTMLButtonElement;
      expect(scanBtn).toBeTruthy();
      await act(async () => {
        scanBtn.click();
      });
      expect(postMessageSpy).toHaveBeenCalledWith('scanQr');

      // Simulate user submitting unreachable Tailscale URL `http://100.64.20.83:7341` + `Mac Studio`
      const urlInput = container.querySelector('[data-testid="pair-url-input"]') as HTMLInputElement;
      const codeInput = container.querySelector('[data-testid="pair-code-input"]') as HTMLInputElement;
      const nameInput = container.querySelector('[data-testid="pair-host-name-input"]') as HTMLInputElement;
      const submitBtn = container.querySelector('[data-testid="pair-submit-btn"]') as HTMLButtonElement;

      await act(async () => {
        setNativeInputValue(urlInput, 'http://100.64.20.83:7341');
        setNativeInputValue(codeInput, '23260590');
        setNativeInputValue(nameInput, 'Mac Studio');
      });

      await act(async () => {
        submitBtn.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // First tried 100.64.20.83 (Load failed), then auto-retried discovered LAN IP 192.0.2.160 and succeeded!
      expect(pairSpy).toHaveBeenCalledTimes(2);
      expect(pairSpy.mock.calls[0]![0]).toBe('http://100.64.20.83:7341');
      expect(pairSpy.mock.calls[1]![0]).toBe('http://192.0.2.160:7341');
    } finally {
      globalThis.fetch = origFetch;
      delete winAny.webkit;
      delete winAny.__DUDU_BONJOUR_HOSTS__;
      delete winAny.__DUDU_LOCAL_IPV4S__;
    }
  });

  it('uses sync instead of scan loop on mount/events, deduplicates multi-NIC hosts, and triggers scan on manual refresh', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => []);
    mockBridge.getActiveHostId = vi.fn(async () => null);
    mockBridge.getConnectionStatus = vi.fn(async () => 'unpaired');

    const postMessageSpy = vi.fn();
    const winAny = window as unknown as Record<string, unknown>;
    winAny.webkit = {
      messageHandlers: {
        duduDiscovery: { postMessage: postMessageSpy },
      },
    };
    winAny.__DUDU_BONJOUR_HOSTS__ = [];
    winAny.__DUDU_LOCAL_IPV4S__ = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === 'http://192.0.2.252:7341/api/v1/health') {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'dudu-gateway',
            version: '0.1.0',
            hostName: 'Mac Studio',
            mdnsHost: 'Mac-Studio.local',
            port: 7341,
            paired: false,
          }),
          { status: 200 },
        );
      }
      if (u === 'http://192.0.2.160:7341/api/v1/health') {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'dudu-gateway',
            version: '0.1.0',
            hostName: 'Mac Studio',
            mdnsHost: 'Mac-Studio.local',
            port: 7341,
            paired: false,
          }),
          { status: 200 },
        );
      }
      throw new TypeError('Load failed');
    }) as unknown as typeof fetch;

    try {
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

      // 1. Mounting sends 'sync', never 'scan'
      expect(postMessageSpy).toHaveBeenCalledWith('sync');
      expect(postMessageSpy).not.toHaveBeenCalledWith('scan');

      // 2. Dispatching Bonjour hosts + dual NICs on 192.0.2.x does NOT call 'scan',
      //    and deduplicates 192.0.2.160 + 192.0.2.252 into ONE Mac Studio row preferring 192.0.2.160
      winAny.__DUDU_BONJOUR_HOSTS__ = [
        {
          name: 'Mac Studio',
          hostName: 'Mac-Studio.local',
          ipv4: '192.0.2.160',
          port: 7341,
        },
        {
          name: 'Mac Studio',
          hostName: 'Mac-Studio.local',
          ipv4: '192.0.2.252',
          port: 7341,
        },
      ];
      winAny.__DUDU_LOCAL_IPV4S__ = ['192.0.2.42'];

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:bonjour-hosts', {
            detail: { hosts: winAny.__DUDU_BONJOUR_HOSTS__, localIps: winAny.__DUDU_LOCAL_IPV4S__ },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(postMessageSpy).not.toHaveBeenCalledWith('scan');

      const rows = container.querySelectorAll('[data-testid="discovered-host-Mac Studio"]');
      expect(rows.length).toBe(1);
      expect(rows[0]!.textContent).toContain('Mac-Studio.local · 192.0.2.160:7341');

      // 3. Clicking manual refresh DOES trigger native 'scan'
      const refreshBtn = container.querySelector(
        '[data-testid="refresh-discovery-btn"]',
      ) as HTMLButtonElement;
      expect(refreshBtn).toBeTruthy();
      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
      });
      expect(postMessageSpy).toHaveBeenCalledWith('scan');
    } finally {
      globalThis.fetch = origFetch;
      delete winAny.webkit;
      delete winAny.__DUDU_BONJOUR_HOSTS__;
      delete winAny.__DUDU_LOCAL_IPV4S__;
    }
  });

  it('opens projects fast without eager library/memory fetches, reuses cached conversation, and aligns Threads with Herdr', async () => {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm({
        name: 'pm-dudu', slug: 'dudu', project: 'dudu', waiting: 0, archived_count: 730,
        archived_tasks: Array.from({ length: 50 }, (_, i) => ({
          id: `alpha-${i}`, title: i ? `Archived task ${i}` : 'Bootstrap schema folder',
          status: 'done', archived_at: '2026-11-27',
        })),
      })],
      tasks: [
        { id: 'alpha-0', pm: 'pm-dudu', title: 'Bootstrap schema folder', status: 'done', archived_at: '2026-11-27' },
        {
          id: 'orphan-task-y',
          number: 1,
          pm: '',
          title: 'Orphan Y should never leak',
          status: 'blocked',
        },
        {
          id: 'dudu-main-thread',
          number: 392,
          pm: 'pm-dudu',
          title: 'Real Dudu Thread',
          status: 'in_progress',
          latest: 'Wiring fast RPC lanes',
        },
      ],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1h',
          title: 'plain-zsh-shell',
          labels: {},
          argv: ['zsh'],
          cwd: '/Users/user/repos/orbit',
          state: 'live',
          status: null,
          created_ms: 1,
          agent: 'zsh',
        } as unknown as HcTerminal,
      ],
      machines: [],
    });

    const pmQuerySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return {
          events: [
            { at: '2026-11-28 10:00:00', type: 'user', text: 'Fast open check', msg_id: 'fast-u1' },
            { at: '2026-11-28 10:00:05', type: 'pm', by: 'hc:t4', text: 'Loaded in 27ms.' },
          ],
          from: 0,
          offset: 2,
          earlier: false,
        };
      }
      if (sub === 'tasks') {
        return {
          tasks: [
            {
              id: 'dudu-old-done',
              number: 120,
              pm: 'pm-dudu',
              title: 'Historical Done Thread',
              status: 'done',
              updated: '2026-11-20 12:00:00',
            },
          ],
          total: 320,
          more: true,
        };
      }
      if (sub === 'library' || sub === 'memory') {
        return { files: [] };
      }
      return {};
    });

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'host-studio', name: 'Mac Studio', url: 'http://192.0.2.160:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'host-studio');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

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

    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLElement;
    expect(projCard).toBeTruthy();

    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Conversation opened using --limit 60 and did NOT eagerly fetch library/memory
    const eventsCalls = pmQuerySpy.mock.calls.filter((c) => c[0] === 'events');
    expect(eventsCalls.length).toBeGreaterThanOrEqual(1);
    expect(eventsCalls[0]![1]).toEqual(['dudu', '--limit', '60']);
    expect(pmQuerySpy.mock.calls.some((c) => c[0] === 'library')).toBe(false);
    expect(pmQuerySpy.mock.calls.some((c) => c[0] === 'memory')).toBe(false);
    expect(container.textContent).toContain('Loaded in 27ms.');

    // 2. Back to Home, then reopen same project -> cached events render synchronously!
    const backBtn = container.querySelector('[data-testid="mobile-back-btn"]') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
      await Promise.resolve();
    });
    const reopenCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLElement;
    await act(async () => {
      reopenCard.click();
    });
    expect(container.textContent).toContain('Loaded in 27ms.');

    // 3. Open Threads sheet -> excludes orphan `pm: ''`, probes `--status finished` with total=320
    const threadsChip = container.querySelector(
      '[data-testid="mobile-workbench-btn"]',
    ) as HTMLButtonElement;
    expect(threadsChip).toBeTruthy();
    await act(async () => {
      threadsChip.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const sheet = container.querySelector('[data-testid="mobile-workbench-sheet"]') as HTMLElement;
    expect(sheet).toBeTruthy();
    expect(sheet.textContent).toContain('Real Dudu Thread');
    expect(sheet.textContent).not.toContain('Orphan Y should never leak');
    expect(sheet.textContent).not.toContain('plain-zsh-shell');

    const finCount = container.querySelector('[data-testid="mobile-threads-finished-count"]');
    expect(finCount?.textContent).toBe('320');

    const finToggle = container.querySelector(
      '[data-testid="mobile-threads-finished-toggle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      finToggle.click();
      await Promise.resolve();
    });
    expect(sheet.textContent).toContain('Historical Done Thread');
    const archived = sheet.querySelector('[data-testid="mobile-threads-archived"]');
    const archivedToggle = archived?.querySelector(
      '[data-testid="mobile-threads-archived-toggle"]',
    ) as HTMLButtonElement | null;
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(archivedToggle?.textContent).toContain('已归档');
    expect(archivedToggle?.textContent).toContain('730');
    expect(archived?.textContent).not.toContain('Bootstrap schema folder');
    await act(async () => {
      archivedToggle?.click();
    });
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(archived?.textContent).toContain('仅显示最近 50 条');
    expect(archived?.textContent).toContain('Bootstrap schema folder');
    expect(finToggle.closest('section')?.textContent).not.toContain('Bootstrap schema folder');
  });

  it('syncs header project dot with outer list status and prevents Log & Doc reader flicker on ledger refreshes', async () => {
    const makeState = (pmOverrides: Partial<PmRecord> = {}): PmStatePayload => ({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [
        createMockPm({
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          status: 'idle',
          waiting: 0,
          context_tokens: 45_000,
          ...pmOverrides,
        }),
      ],
      tasks: [
        {
          id: 'dudu-live-worker',
          number: 10,
          pm: 'pm-dudu',
          title: '锁屏使用交付',
          status: 'in_progress',
          latest: 'Building release package',
        },
      ],
      events: [],
    });

    const currentState = makeState();
    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(currentState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

    let ledgerListener: (() => void) | null = null;
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      ledgerListener = () => cb({ kind: 'tasks', paths: ['/tmp/dudu-test/events.jsonl'] });
      return () => {
        ledgerListener = null;
      };
    });

    let resolveSecondLog: ((val: { entries: Array<Record<string, unknown>> }) => void) | null = null;
    let logCallCount = 0;
    let fileCallCount = 0;

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: [], from: 0, offset: 0, earlier: false };
      }
      if (sub === 'tasks') {
        return { tasks: [], total: 0, more: false };
      }
      if (sub === 'log') {
        logCallCount += 1;
        if (logCallCount === 1) {
          return {
            entries: [
              {
                n: 1,
                at: '2026-11-28 11:00:00',
                by: 'worker-1',
                text: 'Studio build 0.72.10 signed cleanly.',
              },
            ],
          };
        }
        return await new Promise((resolve) => {
          resolveSecondLog = resolve;
        });
      }
      if (sub === 'library') {
        return {
          files: [
            {
              root: 'docs',
              path: 'shared-domain-and-ui-system-review.md',
              name: 'shared-domain-and-ui-system-review.md',
              title: 'Shared Domain Review',
            },
          ],
        };
      }
      if (sub === 'file') {
        fileCallCount += 1;
        return {
          text: '# Shared Domain Review\n\nStable markdown paragraph should never flash to Loading.',
        };
      }
      return {};
    });

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'host-studio', name: 'Mac Studio', url: 'http://100.64.20.83:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'host-studio');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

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

    // 1. Open project card where PM status='idle' (even with in_progress worker, PM dot aligns with desktop idle ring)
    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLElement;
    expect(projCard).toBeTruthy();
    const listDot = container.querySelector(
      '[data-testid="mobile-project-dot-pm-dudu"]',
    ) as HTMLElement;
    expect(listDot.dataset.status).toBe('idle');

    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const headerDot = container.querySelector(
      '[data-testid="mobile-conv-project-dot"]',
    ) as HTMLElement;
    expect(headerDot).toBeTruthy();
    expect(headerDot.dataset.status).toBe('idle');
    expect(headerDot.style.backgroundColor).toBe('transparent');
    expect(headerDot.style.border).toContain('var(--m-dot-work)');

    // If task state updates to blocked/waiting, header dot also flips to amber ('var(--m-dot-wait)')
    pmStateSpy.mockResolvedValue(makeState({ waiting: 1 }));
    await act(async () => {
      ledgerListener?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="mobile-conv-project-dot"]') as HTMLElement).style
        .backgroundColor,
    ).toBe('var(--m-dot-wait)');

    // 2. Open Thread detail Log, trigger ledger refresh while second log fetch is pending -> no flicker to empty
    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const threadRow = container.querySelector(
      '[data-testid="sheet-thread-row-dudu-live-worker"]',
    ) as HTMLButtonElement;
    expect(threadRow).toBeTruthy();
    await act(async () => {
      threadRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const threadDetail = container.querySelector(
      '[data-testid="mobile-thread-detail"]',
    ) as HTMLElement;
    expect(threadDetail).toBeTruthy();
    // Switch from default Conversation tab to Log tab before testing Log refresh stability
    const logSubTab = threadDetail.querySelector(
      '[data-testid="mobile-thread-subtab-log"]',
    ) as HTMLButtonElement;
    expect(logSubTab).toBeTruthy();
    await act(async () => {
      logSubTab.click();
      await Promise.resolve();
    });
    expect(threadDetail.textContent).toContain('Studio build 0.72.10 signed cleanly.');

    // Emit ledgerTick + fresh state while second `log` query stays pending
    pmStateSpy.mockResolvedValue(makeState({ waiting: 1, context_tokens: 46_000 }));
    await act(async () => {
      ledgerListener?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(logCallCount).toBeGreaterThanOrEqual(2);
    expect(threadDetail.textContent).toContain('Studio build 0.72.10 signed cleanly.');
    expect(threadDetail.textContent).not.toContain('暂无新记录');
    expect(threadDetail.textContent).not.toContain('No new records yet');

    await act(async () => {
      resolveSecondLog?.({
        entries: [
          {
            n: 1,
            at: '2026-11-28 11:00:00',
            by: 'worker-1',
            text: 'Studio build 0.72.10 signed cleanly.',
          },
          {
            n: 2,
            at: '2026-11-28 11:01:00',
            by: 'worker-1',
            text: 'Installed onto Studio.',
          },
        ],
      });
      await Promise.resolve();
    });
    expect(threadDetail.textContent).toContain('Installed onto Studio.');

    // 3. Navigate back to index, switch to Library, open doc -> activePm object refresh does not flash Loading
    const sheetBackBtn = container.querySelector(
      '[data-testid="workbench-back-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sheetBackBtn.click();
      await Promise.resolve();
    });

    const libraryTabBtn = container.querySelector(
      '[data-testid="workbench-tab-library"]',
    ) as HTMLButtonElement;
    await act(async () => {
      libraryTabBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const sheet = container.querySelector('[data-testid="workbench-sheet-surface"]') as HTMLElement;
    const docRowBtn = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('shared-domain-and-ui-system-review.md') ||
      b.textContent?.includes('Shared Domain Review'),
    ) as HTMLButtonElement;
    expect(docRowBtn).toBeTruthy();

    await act(async () => {
      docRowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const docReader = container.querySelector('[data-testid="mobile-doc-reader"]') as HTMLElement;
    expect(docReader).toBeTruthy();
    expect(docReader.textContent).toContain('Stable markdown paragraph should never flash to Loading.');
    expect(fileCallCount).toBe(1);

    // Emit multiple state refreshes giving activePm a new object identity each time
    pmStateSpy.mockResolvedValue(makeState({ waiting: 1, context_tokens: 47_000 }));
    await act(async () => {
      ledgerListener?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    pmStateSpy.mockResolvedValue(makeState({ waiting: 1, context_tokens: 48_000 }));
    await act(async () => {
      ledgerListener?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fileCallCount).toBe(1);
    expect(docReader.textContent).toContain('Stable markdown paragraph should never flash to Loading.');
    expect(docReader.textContent).not.toContain('Loading document');
    expect(docReader.textContent).not.toContain('正在读取文档');
  });

  it('keeps MobileComposer focused and natively activates the file input when tapping + while keyboard is open', async () => {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [createMockPm({ waiting: 0 })],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: createMockEvents(), from: 0, offset: 512, earlier: false };
      }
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

    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-orbit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    const attachTrigger = container.querySelector(
      '[data-testid="mobile-attach-btn"]',
    ) as HTMLLabelElement;
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement;

    expect(attachTrigger.tagName).toBe('LABEL');
    expect(attachTrigger.htmlFor).toBe(fileInput.id);
    expect(fileInput.style.display).not.toBe('none');

    // Focus textarea so composer expands and shows accessory row
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="mobile-trigger-at"]')).toBeTruthy();

    // Pressing down on `+` must prevent default so iOS does not blur textarea & collapse composer before click
    const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      attachTrigger.dispatchEvent(mouseDownEvent);
    });
    expect(mouseDownEvent.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-testid="mobile-trigger-at"]')).toBeTruthy();

    // Clicking the `<label htmlFor>` natively activates `<input type="file">`
    const fileClickSpy = vi.fn();
    fileInput.addEventListener('click', fileClickSpy);
    await act(async () => {
      attachTrigger.click();
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(1);
  });

  it('animates iOS thread detail push/pop navigation, diff push/pop, sub-tab switch, and sheet enter/exit without flicker', async () => {
    vi.useFakeTimers();
    try {
      const mockBridge = tauriBridge as unknown as Record<string, unknown>;
      mockBridge.listRemoteHosts = vi.fn(async () => [
        { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
      ]);
      mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
      mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/dudu-test',
        lang: 'zh',
        pms: [createMockPm()],
        tasks: createMockTasks(),
        events: createMockEvents(),
      });
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
      vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
        if (sub === 'events') {
          return { events: createMockEvents(), from: 0, offset: 256, earlier: false };
        }
        if (sub === 'log') {
          return {
            entries: [
              {
                n: 1,
                at: '2026-11-28 09:02:00',
                by: 'worker-auth',
                text: 'status=blocked; Ready for Ed25519 decision',
              },
            ],
            earlier: 0,
            total: 1,
          };
        }
        if (sub === 'session') {
          return { items: [] };
        }
        if (sub === 'change') {
          if (args.includes('--format')) throw new Error('unsupported_diff_format');
          if (args.includes('--file')) {
            return SAMPLE_UNIFIED_DIFF;
          }
          return {
            state: 'ok',
            branch: 'feat/auth-ed25519',
            base: 'main',
            insertions: 2,
            deletions: 1,
            uncommitted: 0,
            commits: [],
            files: [{ path: 'src/auth/signer.ts', status: 'M', insertions: 2, deletions: 1 }],
          };
        }
        return { tasks: [], more: false, total: 0 };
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

      // Enter conversation directly via deep link
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:deep-link', {
            detail: 'dudu://open?project=orbit',
          }),
        );
        await Promise.resolve();
      });

      // 1. Open workbench sheet -> vertical sheet enter + scrim enter
      const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
      await act(async () => {
        wbBtn.click();
        await Promise.resolve();
      });

      const sheetRoot = container.querySelector('[data-testid="mobile-workbench-sheet"]') as HTMLElement;
      const surface = container.querySelector('[data-testid="workbench-sheet-surface"]') as HTMLElement;
      const backdrop = container.querySelector('[data-testid="workbench-backdrop"]') as HTMLElement;
      expect(sheetRoot.dataset.sheetState).toBe('entering');
      expect(surface.className).toContain('m-sheet--entering');
      expect(backdrop.className).toContain('m-scrim--entering');

      // Enter finishes -> idle
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(sheetRoot.dataset.sheetState).toBe('idle');

      // 2. Tap thread row -> Level 1 pushes in from right, Level 0 recedes behind
      const row = container.querySelector('[data-testid="sheet-thread-row-auth-flow"]') as HTMLButtonElement;
      expect(row).toBeTruthy();
      await act(async () => {
        row.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const indexLayer = container.querySelector('[data-testid="workbench-layer-index"]') as HTMLElement;
      const detailLayer = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
      expect(indexLayer.dataset.layerState).toBe('behind');
      expect(indexLayer.className).toContain('m-nav-layer--behind');
      expect(indexLayer.getAttribute('aria-hidden')).toBe('true');

      expect(detailLayer.dataset.layerState).toBe('active');
      expect(detailLayer.className).toContain('m-nav-layer--push-in');

      // 3. Default tab is `对话` (left, thumb at 0%); switch `对话` -> `记录` (right) -> `对话` (left) applies aligned thumb & directional motion
      const sessionTab = container.querySelector('[data-testid="mobile-thread-subtab-session"]') as HTMLButtonElement;
      const logTab = container.querySelector('[data-testid="mobile-thread-subtab-log"]') as HTMLButtonElement;
      const segThumb = sessionTab.parentElement?.querySelector('.m-segment-thumb') as HTMLElement;
      expect(sessionTab.getAttribute('aria-selected')).toBe('true');
      expect(logTab.getAttribute('aria-selected')).toBe('false');
      expect(segThumb.style.transform).toContain('0%');

      await act(async () => {
        logTab.click();
        await Promise.resolve();
      });
      let subPane = container.querySelector('[data-testid="mobile-thread-subtab-pane"]') as HTMLElement;
      expect(subPane.dataset.subtab).toBe('log');
      expect(subPane.className).toContain('m-subtab-enter-right');
      expect(segThumb.style.transform).toContain('100%');

      await act(async () => {
        sessionTab.click();
        await Promise.resolve();
      });
      subPane = container.querySelector('[data-testid="mobile-thread-subtab-pane"]') as HTMLElement;
      expect(subPane.dataset.subtab).toBe('session');
      expect(subPane.className).toContain('m-subtab-enter-left');
      expect(segThumb.style.transform).toContain('0%');

      // 4. Tap `查看改动 Diff` -> Level 2 pushes in, Level 1 recedes behind
      const diffBtn = container.querySelector('[data-testid="mobile-open-diff-btn"]') as HTMLButtonElement;
      await act(async () => {
        diffBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const diffLayer = container.querySelector('[data-testid="workbench-layer-diff"]') as HTMLElement;
      expect(diffLayer.dataset.layerState).toBe('active');
      expect(diffLayer.className).toContain('m-nav-layer--push-in');
      expect(detailLayer.dataset.layerState).toBe('behind');
      expect(detailLayer.className).toContain('m-nav-layer--behind');

      // 5. Tap `<` Back from Diff -> Level 2 pops out, Level 1 becomes active, Level 2 unmounts after 250ms
      const backFromDiff = container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement;
      await act(async () => {
        backFromDiff.click();
        await Promise.resolve();
      });
      expect(diffLayer.dataset.layerState).toBe('exiting');
      expect(diffLayer.className).toContain('m-nav-layer--pop-out');
      expect(detailLayer.dataset.layerState).toBe('active');

      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      expect(container.querySelector('[data-testid="workbench-layer-diff"]')).toBeNull();

      // 6. Tap `<` Back from Thread Detail -> Level 1 pops out retaining content, Level 0 restores, unmounts after 250ms
      const backFromDetail = container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement;
      await act(async () => {
        backFromDetail.click();
        await Promise.resolve();
      });
      const exitingDetailLayer = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
      expect(exitingDetailLayer.dataset.layerState).toBe('exiting');
      expect(exitingDetailLayer.className).toContain('m-nav-layer--pop-out');
      expect(exitingDetailLayer.textContent).toContain('Auth token rotation');
      expect(indexLayer.dataset.layerState).toBe('active');

      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      expect(container.querySelector('[data-testid="workbench-layer-detail"]')).toBeNull();

      // 7. Close sheet -> closing animation plays with pointer-events none, unmounts after 240ms
      const closeBtn = container.querySelector('[data-testid="workbench-close-btn"]') as HTMLButtonElement;
      await act(async () => {
        closeBtn.click();
        await Promise.resolve();
      });
      expect(sheetRoot.dataset.sheetState).toBe('closing');
      expect(sheetRoot.style.pointerEvents).toBe('none');
      expect(surface.className).toContain('m-sheet--closing');
      expect(backdrop.className).toContain('m-scrim--closing');

      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeNull();

      // 8. Open thread directly from conversation/deep-link -> vertical sheet enter without horizontal push
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:deep-link', {
            detail: 'dudu://open?project=orbit&thread=auth-flow',
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      const directViewport = container.querySelector('[data-testid="workbench-nav-viewport"]') as HTMLElement;
      const directDetail = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
      expect(directViewport.dataset.drillMotion).toBe('none');
      expect(directDetail.dataset.layerState).toBe('active');
      expect(directDetail.className).not.toContain('m-nav-layer--push-in');
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults mobile thread detail to Conversation on left for active/finished threads and falls back to Log for unstarted proposed threads', async () => {
    const tasks = [
      ...createMockTasks(),
      {
        id: 'proposed-task',
        number: 25,
        pm: 'pm-orbit',
        title: 'Unstarted backlog item',
        status: 'proposed',
        log: [
          {
            at: '2026-11-28 09:05:00',
            by: 'pm',
            text: 'Proposed task queued for later dispatch.',
          },
        ],
      },
    ];

    const mockBridge = tauriBridge as unknown as Record<string, unknown>;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm()],
      tasks,
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

    const sessionQueriedIds: string[] = [];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events') {
        return { events: createMockEvents(), total: 3, earlier: 0 };
      }
      if (sub === 'tasks') {
        return { tasks: [], total: 0 };
      }
      if (sub === 'log') {
        if (args[0] === 'proposed-task') {
          return {
            entries: [
              {
                n: 0,
                at: '2026-11-28 09:05:00',
                by: 'pm',
                text: 'Proposed task queued for later dispatch.',
              },
            ],
            earlier: 0,
            total: 1,
          };
        }
        return { entries: [], earlier: 0, total: 0 };
      }
      if (sub === 'session') {
        sessionQueriedIds.push(args[0]);
        return {
          items: [
            {
              type: 'text',
              at: '2026-11-28 09:03:00',
              text: 'Mobile worker transcript loaded.',
            },
          ],
          from: 0,
          earlier: false,
        };
      }
      return {};
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Enter orbit project via deep-link
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('dudu:deep-link', {
          detail: 'dudu://open?project=orbit',
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Workbench -> Threads
    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Tap active thread `auth-flow` -> defaults to Conversation (left) & loads session
    const activeRow = container.querySelector('[data-testid="sheet-thread-row-auth-flow"]') as HTMLButtonElement;
    await act(async () => {
      activeRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    let sessionTab = container.querySelector('[data-testid="mobile-thread-subtab-session"]') as HTMLButtonElement;
    let logTab = container.querySelector('[data-testid="mobile-thread-subtab-log"]') as HTMLButtonElement;
    let segThumb = sessionTab.parentElement?.querySelector('.m-segment-thumb') as HTMLElement;
    expect(sessionTab.getAttribute('aria-selected')).toBe('true');
    expect(logTab.getAttribute('aria-selected')).toBe('false');
    expect(segThumb.style.transform).toContain('0%');
    expect(sessionQueriedIds).toContain('auth-flow');
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'Mobile worker transcript loaded.',
    );

    // Go back to Threads index
    const backBtn = container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 2. Tap unstarted proposed thread -> falls back to Log (right, thumb at 100%) without querying session
    const proposedRow = container.querySelector('[data-testid="sheet-thread-row-proposed-task"]') as HTMLButtonElement;
    expect(proposedRow).toBeTruthy();
    await act(async () => {
      proposedRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    sessionTab = container.querySelector('[data-testid="mobile-thread-subtab-session"]') as HTMLButtonElement;
    logTab = container.querySelector('[data-testid="mobile-thread-subtab-log"]') as HTMLButtonElement;
    segThumb = sessionTab.parentElement?.querySelector('.m-segment-thumb') as HTMLElement;
    expect(sessionTab.getAttribute('aria-selected')).toBe('false');
    expect(logTab.getAttribute('aria-selected')).toBe('true');
    expect(segThumb.style.transform).toContain('100%');
    expect(sessionQueriedIds).not.toContain('proposed-task');
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'Proposed task queued for later dispatch.',
    );

    // 3. Tapping Conversation tab on unstarted proposed thread shows friendly empty state without querying session or showing error
    await act(async () => {
      sessionTab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionQueriedIds).not.toContain('proposed-task');
    expect(container.querySelector('[data-testid="mobile-thread-session-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-thread-session-retry"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="mobile-thread-session-proposed-empty"]')?.textContent,
    ).toBe('任务尚未派发，派发执行后将在此显示对话');
  });

  it('shows friendly not-dispatched empty state on mobile for PM-parked & rolled-back proposed tasks while preserving real errors on dispatched tasks', async () => {
    const pm = createMockPm({ pane: 'hc:pm-1' });
    const tasks = [
      {
        id: 'prop-pm-parked',
        number: 183,
        pm: 'pm-orbit',
        title: 'Proposed task parked on PM pane',
        status: 'proposed',
        pane: 'hc:pm-1',
        updated: '2026-12-07 08:50:00',
      },
      {
        id: 'prop-rolled-back',
        number: 184,
        pm: 'pm-orbit',
        title: 'Rolled-back proposed task',
        status: 'proposed',
        pane: '',
        engine: { kind: 'agy', model: 'default' },
        updated: '2026-12-07 08:51:00',
      },
      {
        id: 'dispatched-err',
        number: 185,
        pm: 'pm-orbit',
        title: 'Dispatched review task',
        status: 'review',
        pane: '',
        engine: { kind: 'agy', model: 'default' },
        updated: '2026-12-07 08:52:00',
      },
    ];

    const mockBridge = tauriBridge as unknown as Record<string, unknown>;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac mini', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [pm],
      tasks,
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'pm-1',
          name: 'pm-orbit',
          labels: { pm: 'orbit' },
          argv: ['claude'],
          cwd: '/tmp/orbit',
          state: 'live',
          status: { state: 'idle', app: 'claude' },
          created_ms: 1700000000000,
        },
      ],
      machines: [],
    });

    const sessionQueriedIds: string[] = [];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events') return { events: createMockEvents(), total: 3, earlier: 0 };
      if (sub === 'tasks') return { tasks: [], total: 0 };
      if (sub === 'log') return { entries: [], earlier: 0, total: 0 };
      if (sub === 'session') {
        sessionQueriedIds.push(args[0]);
        throw new Error(`no unambiguous agy session found for task ${args[0]}`);
      }
      return {};
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Enter orbit project
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('dudu:deep-link', {
          detail: 'dudu://open?project=orbit',
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Workbench Sheet -> Threads
    const sheetBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      sheetBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. PM-parked proposed task -> defaults to Log, tapping Conversation shows friendly empty state without querying session
    const parkedRow = container.querySelector('[data-testid="sheet-thread-row-prop-pm-parked"]') as HTMLButtonElement;
    expect(parkedRow).toBeTruthy();
    await act(async () => {
      parkedRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const parkedLogTab = container.querySelector('[data-testid="mobile-thread-subtab-log"]') as HTMLButtonElement;
    const parkedSessionTab = container.querySelector('[data-testid="mobile-thread-subtab-session"]') as HTMLButtonElement;
    expect(parkedLogTab.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      parkedSessionTab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionQueriedIds).not.toContain('prop-pm-parked');
    expect(container.querySelector('[data-testid="mobile-thread-session-error"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="mobile-thread-session-proposed-empty"]')?.textContent,
    ).toBe('任务尚未派发，派发执行后将在此显示对话');

    // Back to threads list
    await act(async () => {
      (container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 2. Rolled-back proposed task -> queries session, handles `no unambiguous agy session found` smoothly as friendly empty state
    const rollbackRow = container.querySelector('[data-testid="sheet-thread-row-prop-rolled-back"]') as HTMLButtonElement;
    expect(rollbackRow).toBeTruthy();
    await act(async () => {
      rollbackRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      (container.querySelector('[data-testid="mobile-thread-subtab-session"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionQueriedIds).toContain('prop-rolled-back');
    expect(container.querySelector('[data-testid="mobile-thread-session-error"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="mobile-thread-session-proposed-empty"]')?.textContent,
    ).toBe('任务尚未派发，派发执行后将在此显示对话');

    // Back to threads list
    await act(async () => {
      (container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 3. Real dispatched task -> error card + Retry button MUST still appear
    const dispatchedRow = container.querySelector('[data-testid="sheet-thread-row-dispatched-err"]') as HTMLButtonElement;
    expect(dispatchedRow).toBeTruthy();
    await act(async () => {
      dispatchedRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const errEl = container.querySelector('[data-testid="mobile-thread-session-error"]') as HTMLElement;
    expect(errEl).toBeTruthy();
    expect(errEl.textContent).toContain('会话转写读取失败');
    expect(errEl.textContent).toContain('no unambiguous agy session found for task dispatched-err');
    expect(container.querySelector('[data-testid="mobile-thread-session-retry"]')).toBeTruthy();
  });

  it('displays project display_name / space_name (e.g. 工单处理 instead of issues) consistently across mobile home, triage, conversation header, composer, and project info', async () => {
    // 1. Unit priority check: display_name -> space_name -> project -> stripped name
    const remoteIssuesPm: PmRecord = {
      name: 'dev/pm-issues',
      sourceName: 'pm-issues',
      machine: 'dev',
      project: 'issues',
      display_name: '工单处理',
      space_name: '工单处理',
      repo: '/home/dev/project/issues',
      pane: 'hc:t10z',
      kind: 'claude',
      model: 'claude-opus-4-6',
    };
    expect(projectDisplayName(remoteIssuesPm)).toBe('工单处理');
    expect(resolveMobilePmDisplayName(remoteIssuesPm)).toBe('工单处理');
    expect(
      projectDisplayName({
        machine: 'dev',
        name: 'dev/pm-issues',
        project: 'issues',
        space_name: '工单处理',
      }),
    ).toBe('工单处理');
    expect(
      resolveMobilePmDisplayName({
        machine: 'dev',
        name: 'dev/pm-issues',
        project: 'issues',
        space_name: '工单处理',
      }),
    ).toBe('工单处理');
    expect(projectDisplayName({ name: 'pm-issues', project: 'issues' })).toBe('issues');
    expect(projectDisplayName({ machine: 'dev', name: 'dev/pm-issues' })).toBe('issues');

    // 2. End-to-end mobile rendering check with real remote `dev` pm-issues payload
    const mockBridge = tauriBridge as unknown as Record<string, unknown>;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac Studio', url: 'http://100.64.0.1:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [
          {
            name: 'pm-issues',
            project: 'issues',
            display_name: '工单处理',
            space_name: '工单处理',
            repo: '/home/dev/project/issues',
            pane: 'hc:t10z',
            kind: 'claude',
            model: 'claude-opus-4-6',
            counts: { working: 1, waiting: 1, review: 0, proposed: 0, merged_today: 0 },
          },
        ],
        tasks: [
          {
            id: 'issues-site-d08',
            number: 18,
            pm: 'pm-issues',
            title: '站点 D08 工单定位',
            status: 'blocked',
            options: ['升级补丁', '继续观察'],
            log: [
              {
                at: '2026-11-29 22:00:00',
                by: 'pm',
                text: '是否直接推送补丁到现场？',
              },
            ],
          },
        ],
        events: [
          {
            at: '2026-11-29 22:00:00',
            by: 'pm',
            pm: 'pm-issues',
            task: 'issues-site-d08',
            kind: 'report',
            status: 'blocked',
            text: '是否直接推送补丁到现场？',
          },
        ],
      },
    });

    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'dev/t10z',
          labels: { pm: 'issues' },
          argv: ['claude'],
          cwd: '/home/dev/project/issues',
          state: 'live',
          status: { state: 'done' },
          created_ms: Date.now() - 60_000,
        },
      ],
      machines: [
        {
          name: 'dev',
          target: 'dev',
          id: 'm-dev',
          host: 'dev',
          version: '1.0.0',
          state: 'connected',
        },
      ],
    });

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') return { events: [], total: 0, earlier: 0 };
      if (sub === 'tasks') return { tasks: [], total: 0 };
      return {};
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Home project row displays `工单处理`, NOT raw slug `issues`
    const issuesRow = container.querySelector(
      '[data-testid="mobile-project-card-dev/pm-issues"]',
    ) as HTMLButtonElement;
    expect(issuesRow).toBeTruthy();
    expect(issuesRow.textContent).toContain('工单处理');
    expect(issuesRow.textContent).not.toContain('issues');

    // Triage deck displays `工单处理`
    const triageDeck = container.querySelector('[data-testid="waiting-triage-deck"]');
    expect(triageDeck?.textContent).toContain('工单处理');
    expect(triageDeck?.textContent).not.toContain('issues');

    // Tap into conversation view -> top header & composer placeholder show `工单处理`
    await act(async () => {
      issuesRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const convHeader = container.querySelector('[data-testid="mobile-conversation-header"]');
    expect(convHeader?.textContent).toContain('工单处理');
    expect(convHeader?.textContent).not.toContain('issues');

    const composerTextarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    expect(composerTextarea?.placeholder).toContain('工单处理');

    // Open project info sheet -> shows `工单处理`
    const titlePill = container.querySelector(
      '[data-testid="mobile-conv-project-pill"]',
    ) as HTMLButtonElement;
    expect(titlePill).toBeTruthy();
    await act(async () => {
      titlePill.click();
      await Promise.resolve();
    });
    const infoSheet = container.querySelector('[data-testid="mobile-project-info-sheet"]');
    expect(infoSheet?.textContent).toContain('工单处理');
  });

  it('edits an already-paired host display name and IP on mobile with validation, token preservation, and bootstrap refresh', async () => {
    const storedHosts: Array<{
      id: string;
      name: string;
      baseUrl: string;
      token: string;
      online: boolean;
    }> = [
      {
        id: 'mac-1',
        name: 'Old Mac mini',
        baseUrl: 'http://192.168.1.10:7341',
        token: 'keep-this-pairing-token',
        online: true,
      },
    ];

    const mockBridge = tauriBridge as unknown as Record<string, unknown>;
    mockBridge.listRemoteHosts = vi.fn(async () =>
      storedHosts.map((h) => ({
        id: h.id,
        name: h.name,
        baseUrl: h.baseUrl,
        online: h.online,
      })),
    );
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
    const updateHostSpy = vi.fn(
      async (hostId: string, patch: { name?: string; baseUrl?: string }) => {
        const idx = storedHosts.findIndex((h) => h.id === hostId);
        expect(idx).toBeGreaterThanOrEqual(0);
        storedHosts[idx] = {
          ...storedHosts[idx]!,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
          token: storedHosts[idx]!.token,
        };
        return storedHosts[idx]!;
      },
    );
    mockBridge.updateRemoteHost = updateHostSpy;

    const bootstrapSpy = vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user',
      ledgerHome: '/Users/user/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '1.0.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: [],
      events: [],
    });
    const pmRemoteSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="active-host-pill"]')?.textContent).toContain(
      'Old Mac mini',
    );

    const bootstrapCallsBefore = bootstrapSpy.mock.calls.length;
    const pmStateCallsBefore = pmStateSpy.mock.calls.length;
    const pmRemoteCallsBefore = pmRemoteSpy.mock.calls.length;

    // Open Host Management screen
    const hostPill = container.querySelector(
      '[data-testid="active-host-pill"]',
    ) as HTMLButtonElement;
    await act(async () => {
      hostPill.click();
      await Promise.resolve();
    });

    // Click Edit button on saved host
    const editBtn = container.querySelector('[data-testid="edit-host-mac-1"]') as HTMLButtonElement;
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn.click();
      await Promise.resolve();
    });

    const nameInput = container.querySelector(
      '[data-testid="edit-host-name-mac-1"]',
    ) as HTMLInputElement;
    const urlInput = container.querySelector(
      '[data-testid="edit-host-url-mac-1"]',
    ) as HTMLInputElement;
    const saveBtn = container.querySelector(
      '[data-testid="save-edit-host-mac-1"]',
    ) as HTMLButtonElement;

    expect(nameInput.value).toBe('Old Mac mini');
    expect(urlInput.value).toBe('http://192.168.1.10:7341');

    // Invalid IP/port shows validation error and does not call updateRemoteHost
    await act(async () => {
      setNativeInputValue(urlInput, '192.168.1.10:70000');
    });
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="edit-host-error-mac-1"]')?.textContent).toBeTruthy();
    expect(updateHostSpy).not.toHaveBeenCalled();

    // Update display name and bare Tailscale IP (smartly normalized to http://...:7341)
    await act(async () => {
      setNativeInputValue(nameInput, '办公室 Mac Studio');
      setNativeInputValue(urlInput, '100.64.10.65');
    });
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateHostSpy).toHaveBeenCalledWith('mac-1', {
      name: '办公室 Mac Studio',
      baseUrl: 'http://100.64.10.65:7341',
    });
    // Token preserved, form closed, host row updated
    expect(storedHosts[0]?.token).toBe('keep-this-pairing-token');
    expect(container.querySelector('[data-testid="edit-host-form-mac-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="saved-host-mac-1"]')?.textContent).toContain(
      '办公室 Mac Studio',
    );
    expect(container.querySelector('[data-testid="saved-host-mac-1"]')?.textContent).toContain(
      '100.64.10.65:7341',
    );

    // Editing the active host triggers fresh bootstrap, state, and remote-states sync
    expect(bootstrapSpy.mock.calls.length).toBeGreaterThan(bootstrapCallsBefore);
    expect(pmStateSpy.mock.calls.length).toBeGreaterThan(pmStateCallsBefore);
    expect(pmRemoteSpy.mock.calls.length).toBeGreaterThan(pmRemoteCallsBefore);

    // Navigate back to Home -> active host pill immediately shows the updated display name
    const backBtn = container.querySelector('[data-testid="mobile-pair-back-btn"]') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="active-host-pill"]')?.textContent).toContain(
      '办公室 Mac Studio',
    );
  });

  it('closes host edit form immediately with saved feedback when background sync hangs or fails, and exits spinner with error on save failure', async () => {
    const storedHosts = [
      {
        id: 'host-a',
        name: 'Host A',
        baseUrl: 'http://192.0.2.10:7341',
        token: 'keep-this-pairing-token',
        online: true,
      },
    ];

    let failNextUpdate: Error | null = null;
    const mockBridge = tauriBridge as unknown as Record<string, unknown>;
    mockBridge.listRemoteHosts = vi.fn(async () =>
      storedHosts.map((h) => ({
        id: h.id,
        name: h.name,
        baseUrl: h.baseUrl,
        online: h.online,
      })),
    );
    mockBridge.getActiveHostId = vi.fn(async () => 'host-a');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
    mockBridge.updateRemoteHost = vi.fn(
      async (hostId: string, patch: { name?: string; baseUrl?: string }) => {
        if (failNextUpdate) {
          const err = failNextUpdate;
          failNextUpdate = null;
          throw err;
        }
        const idx = storedHosts.findIndex((h) => h.id === hostId);
        storedHosts[idx] = {
          ...storedHosts[idx]!,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        };
        return storedHosts[idx]!;
      },
    );

    const bootstrapMock = {
      platform: 'macos',
      homeDir: '/Users/user-a',
      ledgerHome: '/Users/user-a/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '1.0.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    };
    const stateMock: PmStatePayload = {
      home: '/Users/user-a/.dudu',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: [],
      events: [],
    };

    const bootstrapSpy = vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue(bootstrapMock);
    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(stateMock);
    const pmRemoteSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    const hcTerminalsSpy = vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    const pmTokensSpy = vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      contract_version: 1,
      version: 1,
      lang: 'zh',
      scope: 'all',
      generated_at: '2026-12-04 12:00:00',
      scan_ms: 10,
      projects: {},
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Host Management and enter edit mode
    await act(async () => {
      (container.querySelector('[data-testid="active-host-pill"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await act(async () => {
      (container.querySelector('[data-testid="edit-host-host-a"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // Simulate unreachable/stalled gateway during post-save background resync
    let rejectState: ((err: Error) => void) | null = null;
    let rejectRemote: ((err: Error) => void) | null = null;
    let rejectTokens: ((err: Error) => void) | null = null;
    bootstrapSpy.mockImplementation(() => new Promise(() => {}));
    pmStateSpy.mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectState = rej;
        }),
    );
    pmRemoteSpy.mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectRemote = rej;
        }),
    );
    hcTerminalsSpy.mockImplementation(() => new Promise(() => {}));
    pmTokensSpy.mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectTokens = rej;
        }),
    );

    const nameInput = container.querySelector(
      '[data-testid="edit-host-name-host-a"]',
    ) as HTMLInputElement;
    const urlInput = container.querySelector(
      '[data-testid="edit-host-url-host-a"]',
    ) as HTMLInputElement;
    const saveBtn = container.querySelector(
      '[data-testid="save-edit-host-host-a"]',
    ) as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(nameInput, 'Host A Updated');
      setNativeInputValue(urlInput, '192.0.2.20:7341');
    });

    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Save completed immediately: edit form closed, no stuck spinner, updated host & saved feedback visible
    expect(container.querySelector('[data-testid="edit-host-form-host-a"]')).toBeNull();
    expect(container.querySelector('[data-testid="saved-host-host-a"] .spinner')).toBeNull();
    expect(container.querySelector('[data-testid="edit-host-saved-notice"]')?.textContent).toContain(
      '主机配置已保存',
    );
    expect(container.querySelector('[data-testid="saved-host-host-a"]')?.textContent).toContain(
      'Host A Updated',
    );
    expect(container.querySelector('[data-testid="saved-host-host-a"]')?.textContent).toContain(
      '192.0.2.20:7341',
    );
    // Background resync was still started (with force=true for URL change)
    expect(pmTokensSpy).toHaveBeenLastCalledWith(null, true);

    // Reopening edit form shows an enabled Save button (not stuck in saving state)
    await act(async () => {
      (container.querySelector('[data-testid="edit-host-host-a"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    const reopenedSaveBtn = container.querySelector(
      '[data-testid="save-edit-host-host-a"]',
    ) as HTMLButtonElement;
    expect(reopenedSaveBtn).toBeTruthy();
    expect(reopenedSaveBtn.disabled).toBe(false);
    expect(reopenedSaveBtn.querySelector('.spinner')).toBeNull();

    // Save failure: spinner exits cleanly, form stays open, and error message is rendered
    failNextUpdate = new Error('storage write failed');
    await act(async () => {
      reopenedSaveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="edit-host-form-host-a"]')).toBeTruthy();
    expect(reopenedSaveBtn.disabled).toBe(false);
    expect(reopenedSaveBtn.querySelector('.spinner')).toBeNull();
    expect(container.querySelector('[data-testid="edit-host-error-host-a"]')?.textContent).toContain(
      'storage write failed',
    );

    // Pure rename (URL unchanged) completes immediately and does not force-rescan tokens
    pmTokensSpy.mockClear();
    const reopenedNameInput = container.querySelector(
      '[data-testid="edit-host-name-host-a"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(reopenedNameInput, 'Host A Renamed');
    });
    await act(async () => {
      reopenedSaveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="edit-host-form-host-a"]')).toBeNull();
    expect(container.querySelector('[data-testid="saved-host-host-a"]')?.textContent).toContain(
      'Host A Renamed',
    );
    for (const call of pmTokensSpy.mock.calls) {
      expect(call[1]).toBe(false);
    }

    // Late rejection of background sync promises must not break state or throw unhandled errors
    await act(async () => {
      rejectState?.(new Error('gateway unreachable'));
      rejectRemote?.(new Error('gateway unreachable'));
      rejectTokens?.(new Error('gateway unreachable'));
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it('resets editSaving and ignores stale save resolution when switching edited host mid-save', async () => {
    let resolveHostASave: (() => void) | null = null;
    const onUpdateHost = vi.fn(
      (hostId: string) =>
        new Promise<void>((resolve) => {
          if (hostId === 'host-a') {
            resolveHostASave = resolve;
          } else {
            resolve();
          }
        }),
    );

    const hosts = [
      { id: 'host-a', name: 'Host A', url: 'http://192.0.2.10:7341', online: true },
      { id: 'host-b', name: 'Host B', url: 'http://198.51.100.10:7341', online: true },
    ];

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MobilePairView
          hosts={hosts}
          activeHostId="host-a"
          connectionStatus="connected"
          lang="zh"
          theme="graphite"
          onToggleLang={() => {}}
          onCycleTheme={() => {}}
          onPaired={() => {}}
          onSelectHost={() => {}}
          onUpdateHost={onUpdateHost}
          onRemoveHost={() => {}}
        />,
      );
      await Promise.resolve();
    });

    // Open Host A edit form and click Save (stays pending)
    await act(async () => {
      (container.querySelector('[data-testid="edit-host-host-a"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    const saveBtnA = container.querySelector(
      '[data-testid="save-edit-host-host-a"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtnA.click();
      await Promise.resolve();
    });
    expect(saveBtnA.disabled).toBe(true);
    expect(saveBtnA.querySelector('.spinner')).toBeTruthy();

    // Switch to editing Host B before Host A's async save resolves
    await act(async () => {
      (container.querySelector('[data-testid="edit-host-host-b"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    const saveBtnB = container.querySelector(
      '[data-testid="save-edit-host-host-b"]',
    ) as HTMLButtonElement;
    expect(saveBtnB).toBeTruthy();
    expect(saveBtnB.disabled).toBe(false);
    expect(saveBtnB.querySelector('.spinner')).toBeNull();

    // When Host A's stale save resolves, Host B's edit form must remain open and usable
    await act(async () => {
      resolveHostASave?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="edit-host-form-host-b"]')).toBeTruthy();
    expect(
      (container.querySelector('[data-testid="save-edit-host-host-b"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('lazy-loads /api/v1/tokens without 60s background polling and reuses cache within 5-minute TTL', async () => {
    vi.useFakeTimers();
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    const prevList = mockBridge.listRemoteHosts;
    const prevActive = mockBridge.getActiveHostId;
    const prevStatus = mockBridge.getConnectionStatus;
    const prevOnStatus = mockBridge.onConnectionStatusChange;
    try {
      const statusCbs: Array<(s: string) => void> = [];
      mockBridge.listRemoteHosts = vi.fn(async () => [
        { id: 'host-a', name: 'Studio', baseUrl: 'http://198.51.100.1:7341', online: true },
      ]);
      mockBridge.getActiveHostId = vi.fn(async () => 'host-a');
      mockBridge.getConnectionStatus = vi.fn(async () => 'connected');
      mockBridge.onConnectionStatusChange = vi.fn((cb: (s: string) => void) => {
        statusCbs.push(cb);
        return () => {};
      });
      vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
        platform: 'ios',
        homeDir: '~',
        ledgerHome: '~/.dudu',
        hcAvailable: true,
        hcPath: null,
        hcVersion: null,
        pythonPath: null,
        pmlibAvailable: true,
        pmlibVersion: null,
      });
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/dudu',
        lang: 'zh',
        pms: [createMockPm()],
        tasks: [],
        events: [],
      });
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      const pmTokensSpy = vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
        contract_version: 1,
        version: 1,
        lang: 'zh',
        scope: 'all',
        generated_at: '2026-12-05 07:00:00',
        scan_ms: 5,
        projects: { __all__: { ranges: {} } },
      });

      root = createRoot(container);
      await act(async () => {
        root!.render(
          <AppProvider>
            <MobileShell />
          </AppProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Initial Home load fetches tokens once
      expect(pmTokensSpy).toHaveBeenCalledTimes(1);

      // 3 minutes of foreground idle + connection status bounces must NOT trigger 60s token polling
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180_000);
        for (const fn of statusCbs) fn('reconnecting');
        await Promise.resolve();
      });
      await act(async () => {
        for (const fn of statusCbs) fn('connected');
        await Promise.resolve();
      });
      expect(pmTokensSpy).toHaveBeenCalledTimes(1);

      // Opening Tokens sheet within 5-minute TTL reuses cache (0 extra requests)
      const pulsePill = container.querySelector(
        '[data-testid="mobile-token-pulse-pill"]',
      ) as HTMLButtonElement | null;
      if (pulsePill) {
        await act(async () => {
          pulsePill.click();
          await Promise.resolve();
        });
        expect(pmTokensSpy).toHaveBeenCalledTimes(1);
      }

      // After 5-minute TTL expires, a connection refresh / sheet open lazily refreshes tokens
      await act(async () => {
        await vi.advanceTimersByTimeAsync(130_000);
        for (const fn of statusCbs) fn('reconnecting');
        await Promise.resolve();
      });
      await act(async () => {
        for (const fn of statusCbs) fn('connected');
        await Promise.resolve();
      });
      expect(pmTokensSpy).toHaveBeenCalledTimes(2);
    } finally {
      mockBridge.listRemoteHosts = prevList;
      mockBridge.getActiveHostId = prevActive;
      mockBridge.getConnectionStatus = prevStatus;
      mockBridge.onConnectionStatusChange = prevOnStatus;
      vi.useRealTimers();
    }
  });

  it('renders explicit weighted_tokens & estimated_cost_usd on MobileTokensSheet (zh/en, 97% cache_read, no 芯片 or 省 $)', async () => {
    const weightedPayload = {
      scan_ms: 12,
      projects: {
        __all__: {
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 20_000_000,
                weighted_tokens: 2_350_000,
                input_tokens: 300_000,
                output_tokens: 120_000,
                cache_read_tokens: 19_580_000,
                cache_write_tokens: 0,
                prompt_tokens: 19_880_000,
                requests: 88,
                errors: 0,
                tasks: 3,
                sessions: 5,
                cost_usd: 11.75,
                estimated_cost_usd: 11.75,
                cache_savings_usd: 88.1,
                cache_hit_rate: 0.9849,
                pm_tokens: 2_000_000,
                pm_weighted_tokens: 235_000,
                pm_cost_usd: 1.18,
                pm_estimated_cost_usd: 1.18,
                pm_requests: 12,
                pm_sessions: 1,
              },
              pm: {
                total_tokens: 2_000_000,
                weighted_tokens: 235_000,
                cost_usd: 1.18,
                estimated_cost_usd: 1.18,
                requests: 12,
                share: 0.1,
              },
              buckets: [
                {
                  key: '09:00',
                  label: '09:00',
                  total_tokens: 20_000_000,
                  weighted_tokens: 2_350_000,
                  cost_usd: 11.75,
                  estimated_cost_usd: 11.75,
                  requests: 88,
                  by_agent_tokens: { claude: 20_000_000 },
                  by_agent_cost: { claude: 11.75 },
                  by_agent_requests: { claude: 88 },
                },
              ],
              by_task: [
                {
                  id: 't-weighted-mobile',
                  number: 77,
                  title: 'Weighted mobile hero',
                  requests: 88,
                  total_tokens: 20_000_000,
                  weighted_tokens: 2_350_000,
                  cost_usd: 11.75,
                  estimated_cost_usd: 11.75,
                  share: 1,
                },
              ],
              by_model: [],
              by_agent: [],
            },
          },
        },
      },
    };

    const { MobileTokensSheet } = await import('../MobileTokensSheet');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <MobileTokensSheet
          open
          initialScope="__all__"
          lang="zh"
          tokenData={weightedPayload}
          onClose={() => undefined}
        />,
      );
    });

    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$11.75');
    expect(container.querySelector('[data-testid="tokens-hero-secondary"]')?.textContent).toContain('2.4M 有效');
    const capZh = container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent ?? '';
    expect(capZh).toContain('原始 20.0M');
    expect(capZh).toContain('未缓存 300.0K');
    expect(capZh).toContain('读缓 19.6M');
    expect(capZh).toContain('输出 120.0K');
    expect(container.textContent).not.toContain('芯片');
    expect(container.textContent).not.toContain('省 $');
    expect(container.textContent).not.toContain('88.10');

    // English rendering
    await act(async () => {
      root?.render(
        <MobileTokensSheet
          open
          initialScope="__all__"
          lang="en"
          tokenData={weightedPayload}
          onClose={() => undefined}
        />,
      );
    });

    expect(container.querySelector('[data-testid="tokens-hero-value"]')?.textContent).toBe('$11.75');
    expect(container.querySelector('[data-testid="tokens-hero-secondary"]')?.textContent).toContain('2.4M eff');
    const capEn = container.querySelector('[data-testid="tokens-hero-caption"]')?.textContent ?? '';
    expect(capEn).toContain('Raw 20.0M');
    expect(capEn).toContain('Uncached 300.0K');
    expect(capEn).toContain('Cache Rd 19.6M');
    expect(capEn).toContain('Out 120.0K');
    expect(container.textContent).not.toContain('Saved $');
  });
});
