// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { Composer, ProjectConversationView, type ComposerSubmitPayload } from '../index';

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

async function chooseProfile(trigger: HTMLButtonElement, value: string) {
  await act(async () => trigger.click());
  const list = document.getElementById(trigger.getAttribute('aria-controls')!)!;
  const option = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'))
    .find(item => item.firstElementChild?.textContent === value)!;
  await act(async () => option.click());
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

describe('Desktop Composer `/` slash commands & Advisor configuration', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user',
      ledgerHome: '/Users/user/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
      gitAvailable: true,
      gitPath: '/usr/bin/git',
      gitVersion: '2.40.0',
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], files: [] });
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
  });

  it('supports `/` menu keyboard navigation, IME isComposing guard, `/advisor` action, and `/advise` completion & submit', async () => {
    const pm = makePm();
    const state: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [
        { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
        { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
      ],
      pms: [pm],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);

    const onOpenAdvisorConfig = vi.fn();
    const onSubmit = vi.fn(async (_payload: ComposerSubmitPayload) => true as const);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <Composer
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
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // 1. Type `/` -> slash popup opens with `/advisor` and `/advise`
    await act(async () => {
      setNativeTextareaValue(textarea, '/');
    });
    expect(container.querySelector('[data-testid="slash-popup"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="slash-option-advisor"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="slash-option-advise"]')).toBeTruthy();

    // 2. IME isComposing Enter must NOT select command or submit
    await act(async () => {
      textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
      textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(onOpenAdvisorConfig).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe('/');

    // 3. ArrowDown -> highlights `/advise`, Tab -> completes `/advise `
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    expect(
      container
        .querySelector('[data-testid="slash-option-advise"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      );
    });
    expect(textarea.value).toBe('/advise ');
    expect(container.querySelector('[data-testid="slash-popup"]')).toBeNull();

    // 4. Submitting bare `/advise ` shows inline error and does NOT send
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="composer-stage-error"]')?.textContent).toContain(
      '/advise',
    );

    // 5. Submitting `/advise 评估双端状态同步架构` triggers advisor consultation prompt
    await act(async () => {
      setNativeTextareaValue(textarea, '/advise 评估双端状态同步架构');
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flushMicrotasks();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submitted = onSubmit.mock.calls[0][0];
    expect(submitted.slashCommand).toEqual({
      kind: 'advise',
      question: '评估双端状态同步架构',
    });
    expect(submitted.text.startsWith('[顾问咨询]')).toBe(true);
    expect(submitted.text.startsWith('/')).toBe(false);
    expect(submitted.text).toContain('pm.py advise --pm --ask "..."');
    expect(submitted.text).toContain('评估双端状态同步架构');

    // 6. Type `/adv` -> Esc dismisses -> retype `/` -> Enter triggers `/advisor` & clears input
    await act(async () => {
      setNativeTextareaValue(textarea, '/adv');
    });
    expect(container.querySelector('[data-testid="slash-popup"]')).toBeTruthy();
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-testid="slash-popup"]')).toBeNull();

    await act(async () => {
      setNativeTextareaValue(textarea, '');
    });
    await act(async () => {
      setNativeTextareaValue(textarea, '/advisor');
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenAdvisorConfig).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');
  });

  it('opens ProjectHeader Advisor panel from `/advisor`, saves project/global config, resets to global, and supports remote passthrough', async () => {
    let currentState: PmStatePayload = {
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

    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args.includes('--clear')) {
        currentState = {
          ...currentState,
          pms: [
            makePm({
              advisor: { profile: 'opus', max_calls: 2, source: 'global', override: null },
            }),
          ],
        };
        return {
          code: 0,
          stdout: JSON.stringify({
            global: { profile: 'opus', max_calls: 2 },
            project: null,
            effective: { profile: 'opus', max_calls: 2, source: 'global' },
            available_profiles: currentState.profiles,
          }),
          stderr: '',
        };
      }
      if (args.includes('--project')) {
        currentState = {
          ...currentState,
          pms: [
            makePm({
              advisor: {
                profile: 'carbon',
                max_calls: 3,
                source: 'project',
                override: { profile: 'carbon', max_calls: 3 },
              },
            }),
          ],
        };
        return {
          code: 0,
          stdout: JSON.stringify({
            global: { profile: 'opus', max_calls: 2 },
            project: { profile: 'carbon', max_calls: 3 },
            effective: { profile: 'carbon', max_calls: 3, source: 'project' },
            available_profiles: currentState.profiles,
          }),
          stderr: '',
        };
      }
      // Global update
      currentState = {
        ...currentState,
        advisor: { profile: 'carbon', max_calls: 4 },
      };
      return {
        code: 0,
        stdout: JSON.stringify({
          global: { profile: 'carbon', max_calls: 4 },
          project: null,
          effective: { profile: 'carbon', max_calls: 4, source: 'global' },
          available_profiles: currentState.profiles,
        }),
        stderr: '',
      };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Trigger `/advisor` from Composer -> opens PM popover directly to Advisor section
    const textarea = container.querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(textarea, '/adv');
    });
    const advisorOpt = container.querySelector(
      '[data-testid="slash-option-advisor"]',
    ) as HTMLButtonElement;
    expect(advisorOpt).toBeTruthy();
    await act(async () => {
      advisorOpt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    expect(textarea.value).toBe('');
    expect(container.querySelector('[data-testid="pm-meta-popover"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="desktop-advisor-config"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'opus · 2x',
    );
    expect(container.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '全局',
    );

    // Change project advisor profile to `carbon` & increment max_calls to 3 -> Save
    const select = container.querySelector(
      '[data-testid="advisor-profile-select"]',
    ) as HTMLButtonElement;
    const incBtn = container.querySelector(
      '[data-testid="advisor-max-calls-inc"]',
    ) as HTMLButtonElement;
    await chooseProfile(select, 'carbon');
    await act(async () => {
      incBtn.click();
    });

    const saveBtn = container.querySelector(
      '[data-testid="advisor-save-btn"]',
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--project', 'dudu', '--profile', 'carbon', '--max-calls', '3', '--json'],
      null,
      '/Users/user/project/repos/dudu',
    );
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'carbon · 3x',
    );
    expect(container.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '本项目',
    );

    // Reset project override back to global (`--clear`)
    const resetBtn = container.querySelector(
      '[data-testid="advisor-reset-btn"]',
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    await flushMicrotasks();
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--project', 'dudu', '--clear', '--json'],
      null,
      '/Users/user/project/repos/dudu',
    );

    // Switch to Global scope & save global default
    const globalTab = container.querySelector(
      '[data-testid="advisor-scope-global"]',
    ) as HTMLButtonElement;
    await act(async () => {
      globalTab.click();
    });
    await chooseProfile(
        container.querySelector('[data-testid="advisor-profile-select"]') as HTMLButtonElement,
        'carbon',
      );
    await act(async () => {
      (
        container.querySelector('[data-testid="advisor-max-calls-inc"]') as HTMLButtonElement
      ).click();
      (
        container.querySelector('[data-testid="advisor-max-calls-inc"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="advisor-save-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--profile', 'carbon', '--max-calls', '4', '--json'],
      null,
      '/Users/user/project/repos/dudu',
    );
    expect(pmStateSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('forwards remote machine name and strips remote slug prefix when saving remote project Advisor config', async () => {
    const localState: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'en',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [{ name: 'opus', kind: 'claude', model: 'opus', effort: 'high' }],
      pms: [],
      tasks: [],
      events: [],
    };
    const remoteDevState: PmStatePayload = {
      home: '/home/user/.dudu',
      lang: 'en',
      advisor: { profile: '', max_calls: 2 },
      profiles: [{ name: 'neon', kind: 'agy', model: 'gemini-4-neon', effort: 'high' }],
      pms: [
        {
          name: 'pm-remote-api',
          slug: 'remote-api',
          project: 'remote-api',
          display_name: 'remote-api',
          repo: '/home/user/remote-api',
          status: 'idle',
          advisor: { profile: '', max_calls: 2, source: 'none', override: null },
        },
      ],
      tasks: [],
      events: [],
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
    const remoteStatesSpy = vi
      .spyOn(tauriBridge, 'pmRemoteStates')
      .mockResolvedValue({ dev: remoteDevState });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        global: { profile: '', max_calls: 2 },
        project: { profile: 'neon', max_calls: null },
        effective: { profile: 'neon', max_calls: 2, source: 'project' },
        available_profiles: remoteDevState.profiles,
      }),
      stderr: '',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Open PM meta popover via trigger button
    const trigger = container.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.click();
    });
    await flushMicrotasks();

    const select = container.querySelector(
      '[data-testid="advisor-profile-select"]',
    ) as HTMLButtonElement;
    // Remote machine's `neon` profile must be selectable
    await act(async () => select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(select.getAttribute('aria-expanded')).toBe('true');
    await act(async () => select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(select.getAttribute('aria-expanded')).toBe('false');
    await chooseProfile(select, 'neon');
    await act(async () => {
      (container.querySelector('[data-testid="advisor-save-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--project', 'remote-api', '--profile', 'neon', '--json'],
      'dev',
      '/home/user/remote-api',
    );
    expect(remoteStatesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('does not clobber an existing project advisor override when saving Global scope', async () => {
    const projectOverride = { profile: 'carbon', max_calls: 3 };
    let currentState: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [
        { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
        { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
        { name: 'neon', kind: 'agy', model: 'gemini-4-neon', effort: 'high' },
      ],
      pms: [
        makePm({
          advisor: {
            profile: 'carbon',
            max_calls: 3,
            source: 'project',
            override: projectOverride,
          },
        }),
      ],
      tasks: [],
      events: [],
    };

    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async () => {
      // Backend global `pm.py advise config --profile neon --max-calls 4 --json` returns `project: null`
      currentState = {
        ...currentState,
        advisor: { profile: 'neon', max_calls: 4 },
      };
      return {
        code: 0,
        stdout: JSON.stringify({
          global: { profile: 'neon', max_calls: 4 },
          project: null,
          effective: { profile: 'neon', max_calls: 4, source: 'global' },
          available_profiles: currentState.profiles,
        }),
        stderr: '',
      };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      (container.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    // Verify project override is shown initially
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'carbon · 3x',
    );
    expect(container.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '本项目',
    );

    // Switch to Global tab and save new global default (`neon`, 4 calls)
    await act(async () => {
      (container.querySelector('[data-testid="advisor-scope-global"]') as HTMLButtonElement).click();
    });
    await chooseProfile(
        container.querySelector('[data-testid="advisor-profile-select"]') as HTMLButtonElement,
        'neon',
      );
    await act(async () => {
      (container.querySelector('[data-testid="advisor-max-calls-inc"]') as HTMLButtonElement).click();
      (container.querySelector('[data-testid="advisor-max-calls-inc"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="advisor-save-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['advise', 'config', '--profile', 'neon', '--max-calls', '4', '--json'],
      null,
      '/Users/user/project/repos/dudu',
    );
    // Project override MUST remain intact (NOT overwritten by global's `project: null`)!
    expect(container.querySelector('[data-testid="advisor-effective-summary"]')?.textContent).toBe(
      'carbon · 3x',
    );
    expect(container.querySelector('[data-testid="advisor-source-badge"]')?.textContent).toBe(
      '本项目',
    );
  });

  it('does not render duplicate 未启用 text in desktop Advisor header when unconfigured', async () => {
    const state: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: '', max_calls: 2 },
      profiles: [
        { name: 'light', kind: 'claude', model: 'sonnet', effort: 'medium' },
        { name: 'deep', kind: 'claude', model: 'fable', effort: 'high' },
      ],
      pms: [
        makePm({
          advisor: { profile: '', max_calls: 2, source: 'none', override: null },
        }),
      ],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      (container.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    const section = container.querySelector('[data-testid="desktop-advisor-config"]') as HTMLElement;
    expect(section).toBeTruthy();
    expect(section.querySelector('[data-testid="advisor-effective-summary"]')).toBeNull();
    const badge = section.querySelector('[data-testid="advisor-source-badge"]');
    expect(badge?.textContent).toBe('未启用');
    expect(badge?.parentElement?.textContent).toBe('未启用');
  });
});
