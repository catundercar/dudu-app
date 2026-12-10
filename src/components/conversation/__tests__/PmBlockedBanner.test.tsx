// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord } from '../../../bridge/types';
import {
  classifyPmDialog,
  isNonDialogPmErrorKind,
  stripTerminalEnvAnchors,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MobileConversationView } from '../../mobile/MobileConversationView';
import { PmBlockedBanner } from '../PmBlockedBanner';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-sample',
    slug: 'sample',
    display_name: 'Sample Project',
    repo: '/tmp/sample-repo',
    kind: 'claude',
    status: 'blocked',
    terminal: 't15',
    ...overrides,
  };
}

function makeTerm(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: 't15',
    cwd: '/tmp/sample-repo',
    state: 'live',
    created_ms: 1_000,
    labels: { pm: 'sample' },
    argv: ['claude'],
    status_ms: 2_000,
    status: { state: 'error', app: 'claude' },
    ...overrides,
  };
}

const API_ERROR_SCREEN_WITH_ENV = [
  '❯ #env_01a289888888_7ca5798c',
  '  Can the knowledge base be used as context for the agent?',
  '',
  '  Ran 2 shell commands · 1 failed',
  '',
  ':: API Error: The response stopped',
  'arriving. The response above may be',
  'incomplete.',
  '',
  '────────────────────────────────────────',
  '────────────────────────────────────────',
].join('\n');

describe('stripTerminalEnvAnchors and classifyPmDialog (API errors & hc error state)', () => {
  it('strips #env_<8+hex>_<6+hex> anchor lines and inline tokens while preserving ordinary #env_ words', () => {
    const raw = [
      '#env_01a289888888_7ca5798c',
      '❯ #env_01a289888888_7ca5798c',
      '│ > #env_01a289888888_7ca5798c │',
      '❯ #env_01a289888888_7ca5798c Check #env_dev and #env_123 config',
      ':: API Error: The response stopped arriving.',
    ].join('\n');

    const cleaned = stripTerminalEnvAnchors(raw);
    expect(cleaned).not.toContain('#env_01a289888888_7ca5798c');
    expect(cleaned).toContain('❯ Check #env_dev and #env_123 config');
    expect(cleaned).toContain(':: API Error: The response stopped arriving.');
  });

  it('classifies :: API Error with empty composer and hc state=error as api_error with clean joined excerpt', () => {
    const dialog = classifyPmDialog(makeTerm({ status: { state: 'error', app: 'claude' } }), API_ERROR_SCREEN_WITH_ENV);

    expect(dialog).not.toBeNull();
    expect(dialog?.kind).toBe('api_error');
    expect(dialog?.labelKey).toBe('pmBlockedApiError');
    expect(isNonDialogPmErrorKind(dialog?.kind)).toBe(true);
    expect(dialog?.excerpt).toBe(
      ':: API Error: The response stopped arriving. The response above may be incomplete.',
    );
    expect(dialog?.excerpt).not.toContain('#env_');
    expect(dialog?.quickActions).toEqual([
      { id: 'open-terminal', labelKey: 'dialogOpenTerminal', action: 'open_terminal', primary: true },
    ]);
  });

  it('never falls back to unknown interactive prompt when hc state=error and screen is empty or generic', () => {
    const emptyDialog = classifyPmDialog(
      makeTerm({ status: { state: 'error', app: 'claude', msg: 'API Error: upstream timeout' } }),
      '',
    );
    expect(emptyDialog?.kind).toBe('api_error');
    expect(emptyDialog?.labelKey).toBe('pmBlockedApiError');
    expect(emptyDialog?.excerpt).toBe('API Error: upstream timeout');

    const genericDialog = classifyPmDialog(
      makeTerm({ status: { state: 'error', app: 'claude' } }),
      'Something unexpected happened\n────────────────────────',
    );
    expect(genericDialog?.kind).toBe('api_error');
    expect(genericDialog?.labelKey).toBe('pmBlockedApiError');
  });

  it('classifies explicit api_error / non_dialog_error kinds and overloaded / rate limit screens as non-dialog errors', () => {
    const explicitApi = classifyPmDialog(
      makeTerm({ status: { state: 'blocked', app: 'claude', kind: 'api_error' } }),
      ':: API Error: Overloaded',
    );
    expect(explicitApi?.kind).toBe('api_error');

    const explicitNonDialog = classifyPmDialog(
      makeTerm({ status: { state: 'blocked', app: 'claude', kind: 'non_dialog_error' } }),
      'Upstream service unavailable',
    );
    expect(explicitNonDialog?.kind).toBe('api_error');

    const overloadedScreen = classifyPmDialog(
      makeTerm({ status: { state: 'blocked', app: 'claude' } }),
      'API Error: Overloaded\n❯',
    );
    expect(overloadedScreen?.kind).toBe('api_error');

    const rateLimitScreen = classifyPmDialog(
      makeTerm({ status: { state: 'blocked', app: 'claude' } }),
      'Error 429: Rate limit exceeded. Please try again later.\n❯',
    );
    expect(rateLimitScreen?.kind).toBe('quota');
    expect(isNonDialogPmErrorKind(rateLimitScreen?.kind)).toBe(true);
  });

  it('keeps real interactive confirmation dialogs actionable even when an older API Error appears above them', () => {
    const mixedScreen = [
      ':: API Error: The response stopped arriving.',
      '● Retrying after reconnect.',
      'Do you want to allow this bash command?',
      '❯ 1. Yes, allow once',
      '  2. No, cancel',
    ].join('\n');

    const dialog = classifyPmDialog(
      makeTerm({ status: { state: 'blocked', app: 'claude' } }),
      mixedScreen,
    );
    expect(dialog?.kind).toBe('permission');
    expect(dialog?.labelKey).toBe('pmBlockedPermission');
    expect(isNonDialogPmErrorKind(dialog?.kind)).toBe(false);
  });
});

describe('PmBlockedBanner and MobilePmBlockedStrip UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders API error banner without interactive prompt keys, strips #env_ from preview, avoids title truncation, and supports dismiss/open-terminal', async () => {
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({
      text: API_ERROR_SCREEN_WITH_ENV,
      complete: true,
      how: 'screen',
      why: null,
    });
    const openExternalSpy = vi
      .spyOn(tauriBridge, 'openExternalTerminal')
      .mockResolvedValue(undefined);

    const pm = makePm();
    const errTerm = makeTerm({ status: { state: 'error', app: 'claude' }, status_ms: 100 });

    await act(async () => {
      root.render(
        <AppProvider>
          <PmBlockedBanner pm={pm} pmTerm={errTerm} queuedCount={1} lang="zh" />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-testid="pm-blocked-banner"]');
    expect(banner).toBeTruthy();
    expect(banner?.getAttribute('data-dialog-kind')).toBe('api_error');

    const title = container.querySelector('[data-testid="pm-blocked-title"]') as HTMLElement | null;
    expect(title?.textContent).toBe('PM 的 API 请求出错或中断');
    expect(title?.style.whiteSpace).toBe('normal');
    expect(title?.style.textOverflow).not.toBe('ellipsis');

    expect(banner?.textContent).not.toContain('PM 终端正停在交互提示上');
    expect(banner?.textContent).not.toContain('#env_01a289888888_7ca5798c');
    expect(container.querySelector('[data-testid="pm-blocked-queued"]')?.textContent).toContain(
      '1 条消息排队中',
    );
    expect(container.querySelector('[data-testid="pm-blocked-excerpt"]')?.textContent).toContain(
      ':: API Error: The response stopped arriving.',
    );

    // Must never render interactive confirmation buttons
    expect(container.querySelector('[data-testid="pm-blocked-key-allow-enter"]')).toBeNull();
    expect(container.querySelector('[data-testid="pm-blocked-key-yes-y"]')).toBeNull();
    expect(container.querySelector('[data-testid="pm-blocked-key-opt-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="pm-blocked-key-opt-2"]')).toBeNull();
    expect(container.querySelector('[data-testid="pm-blocked-key-esc"]')).toBeNull();

    // Expanding full terminal preview must also omit #env_ anchor lines
    const toggleBtn = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn?.click();
    });
    const pre = container.querySelector('[data-testid="pm-blocked-preview"]');
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toContain(':: API Error: The response stopped');
    expect(pre?.textContent).not.toContain('#env_01a289888888_7ca5798c');

    // Open in terminal action works
    const openBtn = container.querySelector(
      '[data-testid="pm-blocked-open-terminal"]',
    ) as HTMLButtonElement | null;
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn?.click();
    });
    expect(openExternalSpy).toHaveBeenCalledWith('t15', '/tmp/sample-repo');

    // Dismiss hides banner until a newer error arrives (new status_ms)
    const dismissBtn = container.querySelector(
      '[data-testid="pm-blocked-dismiss"]',
    ) as HTMLButtonElement | null;
    expect(dismissBtn).toBeTruthy();
    await act(async () => {
      dismissBtn?.click();
    });
    expect(container.querySelector('[data-testid="pm-blocked-banner"]')).toBeNull();

    await act(async () => {
      root.render(
        <AppProvider>
          <PmBlockedBanner
            pm={pm}
            pmTerm={makeTerm({ status: { state: 'error', app: 'claude' }, status_ms: 200 })}
            queuedCount={0}
            lang="zh"
          />
        </AppProvider>,
      );
    });
    expect(container.querySelector('[data-testid="pm-blocked-banner"]')).toBeTruthy();
  });

  it('does not flicker interactive buttons when hc state=error before hcRead resolves', async () => {
    let resolveRead!: (v: { text: string; complete: boolean; how: string; why: null }) => void;
    vi.spyOn(tauriBridge, 'hcRead').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <AppProvider>
          <PmBlockedBanner
            pm={makePm()}
            pmTerm={makeTerm({ status: { state: 'error', app: 'claude' } })}
            lang="en"
          />
        </AppProvider>,
      );
    });

    const banner = container.querySelector('[data-testid="pm-blocked-banner"]');
    expect(banner?.getAttribute('data-dialog-kind')).toBe('api_error');
    expect(banner?.textContent).toContain('PM API request failed or was interrupted');
    expect(banner?.textContent).not.toContain('interactive prompt');
    expect(container.querySelector('[data-testid="pm-blocked-key-allow-enter"]')).toBeNull();

    await act(async () => {
      resolveRead({ text: API_ERROR_SCREEN_WITH_ENV, complete: true, how: 'screen', why: null });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="pm-blocked-key-allow-enter"]')).toBeNull();
  });

  it('hides interactive pills and strips #env_ anchor lines in MobilePmBlockedStrip on API Error', async () => {
    const pm = makePm({ name: 'pm-sample', slug: 'sample', terminal: 't15' });
    const errTerm = makeTerm({ address: 't15', status: { state: 'error', app: 'claude' } });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/sample-home',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [errTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (op) =>
      op === 'events' ? { events: [], from: 0, offset: 0, earlier: false } : [],
    );
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({
      text: API_ERROR_SCREEN_WITH_ENV,
      complete: true,
      how: 'screen',
      why: null,
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const strip = container.querySelector('[data-testid="mobile-pm-blocked-strip"]');
    expect(strip).toBeTruthy();
    expect(strip?.getAttribute('data-dialog-kind')).toBe('api_error');
    expect(strip?.textContent).toContain('PM 的 API 请求出错或中断');
    expect(strip?.textContent).not.toContain('PM 终端正停在交互提示上');
    expect(strip?.textContent).not.toContain('#env_01a289888888_7ca5798c');
    expect(container.querySelector('[data-testid="mobile-pm-blocked-excerpt"]')?.textContent).toContain(
      ':: API Error: The response stopped arriving.',
    );

    expect(container.querySelector('[data-testid="mobile-quick-key-allow-enter"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quick-key-yes-y"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quick-key-opt-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quick-key-opt-2"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quick-key-esc"]')).toBeNull();

    // Expand full preview on mobile and verify #env_ is stripped
    const toggleBtn = strip?.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn?.click();
    });
    const pre = container.querySelector('[data-testid="mobile-pm-blocked-preview"]');
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toContain(':: API Error: The response stopped');
    expect(pre?.textContent).not.toContain('#env_01a289888888_7ca5798c');

    // Dismiss button hides mobile error strip
    const dismissBtn = container.querySelector(
      '[data-testid="mobile-pm-blocked-dismiss"]',
    ) as HTMLButtonElement | null;
    expect(dismissBtn).toBeTruthy();
    await act(async () => {
      dismissBtn?.click();
    });
    expect(container.querySelector('[data-testid="mobile-pm-blocked-strip"]')).toBeNull();
  });
});
