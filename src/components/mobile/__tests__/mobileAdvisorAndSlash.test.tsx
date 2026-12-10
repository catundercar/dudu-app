// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRemoteBridgeForTests } from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  MobileComposer,
  MobileProjectInfoSheet,
  MobileShell,
  resetMobileHostAdapterStore,
  type MobileComposerSubmitPayload,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string, cursor?: number): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(el, value);
  const pos = cursor ?? value.length;
  el.setSelectionRange(pos, pos);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function setNativeSelectValue(el: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  descriptor?.set?.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    status: 'idle',
    kind: 'claude',
    model: 'opus',
    advisor: {
      profile: 'opus',
      max_calls: 2,
      source: 'global',
      override: null,
    },
    ...overrides,
  };
}

describe('Mobile `/` slash commands & MobileProjectInfoSheet Advisor parity', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-1',
        name: 'Mac Studio',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-1',
        pairedAt: '2026-11-30T00:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-1');
    vi.spyOn(tauriBridge, 'getActiveRemoteHost').mockReturnValue({
      id: 'host-1',
      name: 'Mac Studio',
      baseUrl: 'http://127.0.0.1:7341',
      token: 'tok-1',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], files: [] });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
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
    resetRemoteBridgeForTests();
    vi.restoreAllMocks();
  });

  it('supports MobileComposer `/` menu tap, hardware keyboard nav, IME guard, `/advisor` trigger, and `/advise` submit', async () => {
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [{ name: 'opus', kind: 'claude', model: 'opus', effort: 'high' }],
      pms: [pm],
      tasks: [],
      events: [],
    });

    const onOpenAdvisorConfig = vi.fn();
    const onSubmit = vi.fn(async (_payload: MobileComposerSubmitPayload) => true);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileComposer
            pm={pm}
            tasks={[]}
            onOpenAdvisorConfig={onOpenAdvisorConfig}
            onSubmit={onSubmit}
            lang="zh"
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // Focus textarea -> reveals `/ 命令` accessory chip
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });
    const slashBtn = container.querySelector(
      '[data-testid="mobile-trigger-slash"]',
    ) as HTMLButtonElement;
    expect(slashBtn).toBeTruthy();

    // Tap `/ 命令` -> opens mobile slash popup
    await act(async () => {
      slashBtn.click();
    });
    expect(textarea.value).toBe('/');
    expect(container.querySelector('[data-testid="mobile-slash-popup"]')).toBeTruthy();

    // IME composition Enter must be ignored
    await act(async () => {
      textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
      textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(onOpenAdvisorConfig).not.toHaveBeenCalled();

    // Tap `/advise` -> inserts `/advise `
    const adviseOpt = container.querySelector(
      '[data-testid="mobile-slash-option-advise"]',
    ) as HTMLButtonElement;
    await act(async () => {
      adviseOpt.click();
    });
    expect(textarea.value).toBe('/advise ');
    expect(container.querySelector('[data-testid="mobile-slash-popup"]')).toBeNull();

    // Tap Send with empty `/advise ` -> shows visible error banner and does NOT submit
    const sendBtn = container.querySelector(
      '[data-testid="mobile-send-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="mobile-composer-upload-error"]')?.textContent,
    ).toContain('/advise');

    // Type question & tap Send -> submits consultation directive
    await act(async () => {
      setNativeTextareaValue(textarea, '/advise 检查远端推送并发问题');
    });
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0].slashCommand).toEqual({
      kind: 'advise',
      question: '检查远端推送并发问题',
    });
    expect(onSubmit.mock.calls[0][0].text.startsWith('[顾问咨询]')).toBe(true);
    expect(onSubmit.mock.calls[0][0].text.startsWith('/')).toBe(false);
    expect(onSubmit.mock.calls[0][0].text).toContain('pm.py advise --pm --ask "..."');

    // Type `/` and tap `/advisor` -> clears input & calls `onOpenAdvisorConfig`
    await act(async () => {
      setNativeTextareaValue(textarea, '/');
    });
    const advisorOpt = container.querySelector(
      '[data-testid="mobile-slash-option-advisor"]',
    ) as HTMLButtonElement;
    await act(async () => {
      advisorOpt.click();
    });
    expect(onOpenAdvisorConfig).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');
  });

  it('opens MobileProjectInfoSheet Advisor section from `/advisor` in MobileShell and saves project/remote Advisor config', async () => {
    const pm = makePm({
      name: 'dev/pm-dudu',
      sourceName: 'pm-dudu',
      machine: 'dev',
      slug: 'dudu',
      repo: '/home/user/dudu',
      advisor: {
        profile: 'opus',
        max_calls: 2,
        source: 'global',
        override: null,
      },
    });
    const onRefresh = vi.fn();
    const onPatchedPmAdvisor = vi.fn();
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        global: { profile: 'opus', max_calls: 2 },
        project: { profile: 'carbon', max_calls: 3 },
        effective: { profile: 'carbon', max_calls: 3, source: 'project' },
        available_profiles: [
          { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
          { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
        ],
      }),
      stderr: '',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <MobileProjectInfoSheet
          open
          pm={pm}
          pms={[pm]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="zh"
          theme="graphite"
          globalAdvisor={{ profile: 'opus', max_calls: 2 }}
          profiles={[
            { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
            { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
          ]}
          focusSection="advisor"
          focusNonce={1}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={onRefresh}
          onPatchedPmAdvisor={onPatchedPmAdvisor}
        />,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="mobile-advisor-config"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'opus · 2x',
    );

    const select = container.querySelector(
      '[data-testid="advisor-profile-select"]',
    ) as HTMLSelectElement;
    const incBtn = container.querySelector(
      '[data-testid="advisor-max-calls-inc"]',
    ) as HTMLButtonElement;
    await act(async () => {
      setNativeSelectValue(select, 'carbon');
      incBtn.click();
    });

    const saveBtn = container.querySelector(
      '[data-testid="advisor-save-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--project', 'dudu', '--profile', 'carbon', '--max-calls', '3', '--json'],
      'dev',
      '/home/user/dudu',
    );
    expect(onPatchedPmAdvisor).toHaveBeenCalledWith({
      profile: 'carbon',
      max_calls: 3,
      source: 'project',
      override: { profile: 'carbon', max_calls: 3 },
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="advisor-saved-badge"]')).toBeTruthy();
  });

  it('wires MobileShell `/advisor` in conversation directly to MobileProjectInfoSheet Advisor section', async () => {
    const state: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [
        { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
        { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
      ],
      pms: [makePm()],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Navigate from Home into the project conversation
    const projCard = container.querySelector('[data-testid="mobile-project-card-pm-dudu"]') as
      | HTMLElement
      | null;
    expect(projCard).toBeTruthy();
    await act(async () => {
      projCard!.click();
    });
    await flushMicrotasks();

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement | null;
    expect(textarea).toBeTruthy();

    await act(async () => {
      setNativeTextareaValue(textarea!, '/advisor');
    });
    const advisorOpt = container.querySelector(
      '[data-testid="mobile-slash-option-advisor"]',
    ) as HTMLButtonElement;
    expect(advisorOpt).toBeTruthy();
    await act(async () => {
      advisorOpt.click();
    });
    await flushMicrotasks();

    expect(textarea!.value).toBe('');
    expect(container.querySelector('[data-testid="mobile-project-info-sheet"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-advisor-config"]')).toBeTruthy();
  });

  it('renders all host profiles in MobileProjectInfoSheet dropdown and hydrates via advise config --show --json when state profiles are empty', async () => {
    const tenProfiles = [
      { name: 'light', kind: 'claude', model: 'sonnet', effort: 'medium' },
      { name: 'standard', kind: 'claude', model: 'opus', effort: '' },
      { name: 'hard', kind: 'claude', model: 'opus', effort: 'xhigh' },
      { name: 'deep', kind: 'claude', model: 'fable', effort: 'high' },
      { name: 'opus', kind: 'agy', model: 'claude-opus-5-5-medium', effort: '' },
      { name: 'neon', kind: 'agy', model: 'gemini-4-neon-high', effort: '' },
      { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon-high', effort: '' },
      { name: 'orchestrator', kind: 'agy', model: 'gemini-pro-orchestrator-neon', effort: '' },
      { name: 'neon-medium', kind: 'agy', model: 'gemini-4-neon-medium', effort: '' },
      { name: 'opus-high', kind: 'claude', model: 'opus', effort: 'high' },
    ];
    const pmOff = makePm({
      advisor: {
        profile: '',
        max_calls: 2,
        source: 'none',
        override: null,
      },
    });
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(true);
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        global: { profile: '', max_calls: 2 },
        project: { profile: 'deep', max_calls: 2 },
        effective: { profile: 'deep', max_calls: 2, source: 'project' },
        available_profiles: tenProfiles,
      }),
      stderr: '',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <MobileProjectInfoSheet
          open
          pm={pmOff}
          pms={[pmOff]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="zh"
          theme="paper"
          globalAdvisor={{ profile: '', max_calls: 2 }}
          profiles={[]}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    // Auto-hydration must invoke `advise config --project dudu --show --json`
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--project', 'dudu', '--show', '--json'],
      null,
      '/Users/user/project/repos/dudu',
    );

    const select = container.querySelector(
      '[data-testid="advisor-profile-select"]',
    ) as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);
    for (const p of tenProfiles) {
      expect(optionValues).toContain(p.name);
    }
    // Hydrated live effective config is also reflected
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'deep · 2x',
    );
    expect(container.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '本项目',
    );

    // Even if parent re-renders with updated pm.advisor while profiles prop stays empty,
    // hydrated profiles must NOT vanish from the dropdown!
    await act(async () => {
      root!.render(
        <MobileProjectInfoSheet
          open
          pm={makePm({
            advisor: {
              profile: '',
              max_calls: 3,
              source: 'none',
              override: null,
            },
          })}
          pms={[pmOff]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="zh"
          theme="paper"
          globalAdvisor={{ profile: '', max_calls: 3 }}
          profiles={[]}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    const afterRefreshValues = Array.from(
      (container.querySelector('[data-testid="advisor-profile-select"]') as HTMLSelectElement)
        .options,
    ).map((o) => o.value);
    expect(afterRefreshValues).toContain('deep');
    expect(afterRefreshValues).toContain('opus-high');
  });

  it('renders a single clean 未启用/Off badge without duplication when advisor is off, and shows model + source badge when enabled', async () => {
    const pmOff = makePm({
      advisor: {
        profile: '',
        max_calls: 2,
        source: 'none',
        override: null,
      },
    });
    const profiles = [
      { name: 'light', kind: 'claude', model: 'sonnet', effort: 'medium' },
      { name: 'deep', kind: 'claude', model: 'fable', effort: 'high' },
    ];

    await act(async () => {
      root = createRoot(container);
      root.render(
        <MobileProjectInfoSheet
          open
          pm={pmOff}
          pms={[pmOff]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="zh"
          theme="paper"
          globalAdvisor={{ profile: '', max_calls: 2 }}
          profiles={profiles}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    const section = container.querySelector('[data-testid="mobile-advisor-config"]') as HTMLElement;
    expect(section).toBeTruthy();
    // Must NOT render duplicate summary label alongside the off badge
    expect(section.querySelector('[data-testid="advisor-effective-summary"]')).toBeNull();
    const badge = section.querySelector('[data-testid="advisor-source-badge"]');
    expect(badge?.textContent).toBe('未启用');
    // Header text must contain `未启用` strictly once
    const headerCluster = badge?.parentElement;
    expect(headerCluster?.textContent).toBe('未启用');

    // Explicitly disabled at project level shows distinct `已关闭` + `本项目`
    const pmProjectDisabled = makePm({
      advisor: {
        profile: '',
        max_calls: 2,
        source: 'none',
        override: { profile: '', max_calls: null },
      },
    });
    await act(async () => {
      root!.render(
        <MobileProjectInfoSheet
          open
          pm={pmProjectDisabled}
          pms={[pmProjectDisabled]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="zh"
          theme="paper"
          globalAdvisor={{ profile: 'deep', max_calls: 2 }}
          profiles={profiles}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    expect(section.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      '已关闭',
    );
    expect(section.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '本项目',
    );

    // English off state also shows a single `Off` badge
    await act(async () => {
      root!.render(
        <MobileProjectInfoSheet
          open
          pm={pmOff}
          pms={[pmOff]}
          activeHost={{ id: 'host-1', name: 'Mac Studio', url: 'http://127.0.0.1:7341' }}
          connectionStatus="connected"
          lang="en"
          theme="paper"
          globalAdvisor={{ profile: '', max_calls: 2 }}
          profiles={profiles}
          onClose={() => {}}
          onToggleTheme={() => {}}
          onToggleLang={() => {}}
          onOpenTokens={() => {}}
          onOpenHostSwitcher={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    expect(section.querySelector('[data-testid="advisor-effective-summary"]')).toBeNull();
    expect(section.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe('Off');
  });
});
