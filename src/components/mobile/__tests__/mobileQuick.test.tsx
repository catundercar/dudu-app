// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmStatePayload, QuickSessionRecord } from '../../../bridge/types';
import { QUICK_IDLE_PENDING_GRACE_MS, saveQuickPrefs } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  MobileShell,
  resetMobileHostAdapterStore,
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

function makeQuick(overrides: Partial<QuickSessionRecord> = {}): QuickSessionRecord {
  return {
    id: 'q-20261129-1',
    title: 'Inspect Docker overlay2 usage',
    title_source: 'auto',
    status: 'blocked',
    profile: 'carbon',
    kind: 'agy',
    model: 'carbon',
    effort: 'high',
    terminal: 't2a4',
    pane: 'hc:t2a4',
    cwd: '/Users/user/.dudu/quick/q-20261129-1/work',
    turn_count: 2,
    scratch_files_count: 2,
    context_tokens: 28_000,
    question: {
      tool: 'AskUserQuestion',
      questions: [
        {
          header: 'Cleanup',
          question: 'Prune dangling images older than 14 days?',
          options: [
            { label: 'Prune dangling layers', why: 'Safe', recommended: true },
            { label: 'Generate report only', recommended: false },
          ],
        },
      ],
    },
    created_at: '2026-11-29 00:10:00',
    updated_at: '2026-11-29 00:12:00',
    last_active_ms: Date.now() - 60_000,
    archived_at: null,
    promoted_to: null,
    ...overrides,
  };
}

describe('iOS Mobile No Workspace full flow', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    // Real Storage (Node 22 jsdom) persists across tests; start each one clean.
    window.localStorage?.clear();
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
        pairedAt: '2026-11-29T00:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-1');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: 'dev',
          target: 'ssh:dev',
          id: 'm-dev',
          host: 'dev.local',
          version: '0.1.0',
          state: 'connected',
        },
      ],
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
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('State 1: keeps floating capsule on 0-project host, defaults to No Workspace, picks remote machine/preset, and starts direct session', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        id: 'q-20261129-new',
        session: makeQuick({
          id: 'q-20261129-new',
          title: 'Check dev overlay2',
          status: 'working',
          question: null,
        }),
      }),
      stderr: '',
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-20261129-new',
      items: [{ role: 'user', text: 'Check dev overlay2', ts: '2026-11-29 00:15:00' }],
      prompts_pending: [],
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    const pill = container.querySelector('[data-testid="inbox-quick-composer-pill"]') as HTMLButtonElement;
    expect(pill).not.toBeNull();

    await act(async () => {
      pill.click();
    });
    await flush();

    // First pill is No Workspace and machine/preset micro-pills are shown
    const nwPill = container.querySelector('[data-testid="quick-dispatch-proj-__no_workspace__"]');
    expect(nwPill).not.toBeNull();

    const machinePill = container.querySelector('[data-testid="quick-machine-pill"]') as HTMLButtonElement;
    expect(machinePill).not.toBeNull();
    await act(async () => {
      machinePill.click();
    });
    const devOpt = container.querySelector('[data-testid="quick-machine-opt-dev"]') as HTMLButtonElement;
    await act(async () => {
      devOpt.click();
    });

    const presetPill = container.querySelector('[data-testid="quick-preset-pill"]') as HTMLButtonElement;
    await act(async () => {
      presetPill.click();
    });
    const carbonOpt = container.querySelector('[data-testid="quick-preset-opt-agy:carbon"]') as HTMLButtonElement;
    await act(async () => {
      carbonOpt.click();
    });

    const textarea = container.querySelector('[data-testid="inbox-quick-dispatch-textarea"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(textarea, 'Check dev overlay2');
    });

    const sendBtn = container.querySelector('[data-testid="inbox-quick-dispatch-send"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'start', '--text=Check dev overlay2', '--profile', 'carbon']),
      'dev',
    );
    expect(container.querySelector('[data-testid="mobile-quick-conversation-view"]')).not.toBeNull();
  });

  it('States 1 -> 2 -> 3: settles quick triage from Inbox, filters list, previews scratch files, and promotes to project', async () => {
    const localQuick = makeQuick({ id: 'q-local-1', status: 'blocked' });
    const remoteQuick = makeQuick({
      id: 'q-remote-1',
      title: 'Inspect remote nginx logs',
      status: 'working',
      question: null,
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [localQuick],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [],
        tasks: [],
        quick_sessions: [remoteQuick],
        events: [],
      },
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[0] === 'quick' && args[1] === 'promote') {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, id: 'q-local-1', slug: 'docker-audit' }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    const quickQuerySpy = vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          scratch_files_count: 2,
          items: [
            { type: 'user', text: 'Audit docker disk', at: '2026-11-29 00:10:00' },
            { type: 'text', text: 'Wrote **disk-audit.md** in `work/`.', at: '2026-11-29 00:11:00' },
          ],
        };
      }
      if (sub === 'files' && args.includes('--read')) {
        return {
          id: args[0],
          path: 'disk-audit.md',
          size: 128,
          binary: false,
          text: '# Docker Audit\n19.8 GB reclaimable',
        };
      }
      if (sub === 'files') {
        return {
          id: args[0],
          files: [{ path: 'disk-audit.md', size: 128 }],
        };
      }
      return {};
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // Triage card for blocked QuickSession appears in Inbox
    expect(container.querySelector('[data-testid="triage-card-quick-q-local-1"]')).not.toBeNull();
    const optBtn = container.querySelector('[data-testid="inbox-quick-opt-q-local-1-0"]') as HTMLButtonElement;
    await act(async () => {
      optBtn.click();
    });
    await flush();
    expect(pmExecSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'send', 'q-local-1', '--text=Prune dangling layers', '--async']),
      null,
    );

    // Click compact No Workspace entry card -> opens State 2 List
    const entryCard = container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement;
    await act(async () => {
      entryCard.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="mobile-quick-list-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="quick-session-row-q-local-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="quick-session-row-dev/q-remote-1"]')).not.toBeNull();

    // Filter to ssh:dev
    const sshFilter = container.querySelector('[data-testid="quick-filter-ssh:dev"]') as HTMLButtonElement;
    await act(async () => {
      sshFilter.click();
    });
    expect(container.querySelector('[data-testid="quick-session-row-q-local-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="quick-session-row-dev/q-remote-1"]')).not.toBeNull();

    // Switch back to active and open q-local-1 -> State 3 Direct Conversation
    await act(async () => {
      (container.querySelector('[data-testid="quick-filter-all"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-local-1"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(container.querySelector('[data-testid="mobile-quick-conversation-view"]')).not.toBeNull();
    expect(container.textContent).toContain('disk-audit.md');

    // Open Scratch Files drawer & preview file
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-files-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(quickQuerySpy).toHaveBeenCalledWith('files', ['q-local-1'], null);

    await act(async () => {
      (container.querySelector('[data-testid="quick-file-item-disk-audit.md"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-file-preview-content"]')?.textContent).toContain(
      '19.8 GB reclaimable',
    );

    // Close files sheet and promote via ⋯ menu
    const filesSheetClose = container.querySelector('[data-testid="quick-files-sheet"] button:last-child') as HTMLButtonElement;
    await act(async () => {
      filesSheetClose.click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-more-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="quick-action-promote"]') as HTMLButtonElement).click();
    });
    await flush();

    const nameInput = container.querySelector('[data-testid="promote-project-name-input"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(nameInput, 'docker-audit');
    });
    await act(async () => {
      (container.querySelector('[data-testid="promote-submit-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['quick', 'promote', 'q-local-1', '--name', 'docker-audit', '--json'],
      null,
    );
  });

  it('surfaces explicit error banners when archive or delete fails in mobile quick list', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [makeQuick({ id: 'q-local-1', status: 'idle', question: null })],
      events: [],
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[1] === 'archive') {
        return { code: 1, stdout: '', stderr: 'Permission denied archiving sandbox' };
      }
      if (args[1] === 'delete') {
        throw new Error('Daemon disconnected');
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // Open State 2 List
    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();

    const rowWrapper = container
      .querySelector('[data-testid="quick-session-row-q-local-1"]')!
      .closest('[data-swipe-horizontal="true"]') as HTMLElement;

    const swipeLeft = async () => {
      await act(async () => {
        const startEv = Object.assign(new Event('touchstart', { bubbles: true }), {
          touches: [{ clientX: 240, clientY: 120 }],
        });
        rowWrapper.dispatchEvent(startEv);
      });
      await act(async () => {
        const endEv = Object.assign(new Event('touchend', { bubbles: true }), {
          changedTouches: [{ clientX: 80, clientY: 120 }],
        });
        rowWrapper.dispatchEvent(endEv);
      });
    };

    // Swipe left -> Archive failure surfaces banner
    await swipeLeft();
    await act(async () => {
      (container.querySelector('[data-testid="quick-row-archive-q-local-1"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(['quick', 'archive', 'q-local-1', '--json'], null);
    const errBanner = container.querySelector('[data-testid="quick-list-action-error"]');
    expect(errBanner?.textContent).toContain('Permission denied archiving sandbox');

    // Dismiss and trigger Delete rejection
    await act(async () => {
      (container.querySelector('[data-testid="quick-list-action-error-dismiss"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="quick-list-action-error"]')).toBeNull();

    await swipeLeft();
    await act(async () => {
      (container.querySelector('[data-testid="quick-row-delete-q-local-1"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-delete-confirm-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(['quick', 'delete', 'q-local-1', '--json'], null);
    expect(container.querySelector('[data-testid="quick-list-action-error"]')?.textContent).toContain(
      'Daemon disconnected',
    );
  });

  it('supports iOS docked selection quote bar in Quick Conversation without losing selection on tap and queues into With reply stack', async () => {
    const localQuick = makeQuick({ id: 'q-local-sel', status: 'idle', question: null });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [localQuick],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-local-sel',
      items: [
        { type: 'user', text: 'Inspect disk usage', at: '2026-11-29 00:10:00' },
        {
          type: 'text',
          text: 'Found 19.8 GB of reclaimable overlay2 layers in Docker cache.',
          at: '2026-11-29 00:11:00',
        },
      ],
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-local-sel"]') as HTMLButtonElement).click();
    });
    await flush();

    const quickScroll = container.querySelector('[data-testid="quick-conv-scroll"]') as HTMLElement;
    expect(quickScroll).toBeTruthy();
    expect(quickScroll.style.padding).toBe('14px 16px');
    const replyPara = quickScroll.querySelector('[data-event-key] p') as HTMLElement;
    expect(replyPara).toBeTruthy();

    let liveSel = 'reclaimable overlay2 layers';
    const removeAllRangesSpy = vi.fn(() => {
      liveSel = '';
    });
    vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          isCollapsed: liveSel.length === 0,
          anchorNode: liveSel ? replyPara.firstChild : null,
          focusNode: liveSel ? replyPara.firstChild : null,
          anchorOffset: 0,
          focusOffset: liveSel.length,
          toString: () => liveSel,
          removeAllRanges: removeAllRangesSpy,
        }) as unknown as Selection,
    );

    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
    });

    const bar = container.querySelector('[data-testid="mobile-quote-bar"]') as HTMLElement;
    expect(bar).toBeTruthy();
    // Bottom padding expands while docked selection bar is visible so last message handles are never occluded
    const composer = container.querySelectorAll<HTMLElement>('[data-testid="quick-conv-composer"]');
    expect(composer).toHaveLength(1);
    expect(quickScroll.nextElementSibling).toBe(composer[0]);
    expect(composer[0].style.position).not.toBe('absolute');
    expect(bar.querySelector('[data-testid="mobile-quote-bar-preview"]')?.textContent).toContain(
      'reclaimable overlay2 layers',
    );

    const confirmBtn = bar.querySelector('[data-testid="mobile-quote-bar-confirm"]') as HTMLButtonElement;
    // Simulate iOS clearing selection on touchstart before click fires
    await act(async () => {
      const touchStartEv = Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        touches: [{ clientX: 260, clientY: 740 }],
        changedTouches: [{ clientX: 260, clientY: 740 }],
      });
      confirmBtn.dispatchEvent(touchStartEv);
      liveSel = '';
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(container.querySelector('[data-testid="mobile-quote-bar-confirm"]')).toBe(confirmBtn);

    await act(async () => {
      confirmBtn.click();
    });
    expect(removeAllRangesSpy).toHaveBeenCalled();
    expect(quickScroll.style.padding).toBe('14px 16px');

    const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('reclaimable overlay2 layers');

    const remarkInput = popover.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(remarkInput, '先只清理悬空层');
    });
    await act(async () => {
      (popover.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement).click();
    });

    const tray = container.querySelector('[data-testid="mobile-quote-tray"]') as HTMLElement;
    expect(tray).toBeTruthy();
    expect(tray.textContent).toContain('reclaimable overlay2 layers');
    expect(tray.querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');
  });

  it('strips pm.py delivery envelope and sandbox preamble in rendered mobile user bubbles while keeping quote annotations intact', async () => {
    const localQuick = makeQuick({ id: 'q-clean-bubble', status: 'idle', question: null });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [localQuick],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-clean-bubble',
      items: [
        {
          type: 'user',
          text:
            '[No Workspace Sandbox] You are running in an isolated empty sandbox directory: /Users/user/.dudu/quick/q-clean-bubble/work\n' +
            '- Write any scripts, data files, or reports inside this sandbox directory.\n\n' +
            'hi',
          at: '2026-11-29 07:35:00',
        },
        { type: 'text', text: 'Hi — what do you want to work on?', at: '2026-11-29 07:35:28' },
        {
          type: 'user',
          text:
            '[from pm.py cmd #env_01a227a31fd7_d72af66f] > [↩ Assistant](quote:a:1)\n' +
            '> Hi — what do you want to work on?\n\n' +
            '帮我查磁盘',
          at: '2026-11-29 09:08:52',
        },
        { type: 'text', text: '好的，马上查。', at: '2026-11-29 09:08:57' },
      ],
      prompts_pending: [],
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-clean-bubble"]') as HTMLButtonElement).click();
    });
    await flush();

    const scrollText = container.querySelector('[data-testid="quick-conv-scroll"]')?.textContent || '';
    expect(scrollText).not.toContain('[from pm.py');
    expect(scrollText).not.toContain('#env_01a227a31fd7_d72af66f');
    expect(scrollText).not.toContain('[No Workspace Sandbox]');
    expect(scrollText).toContain('hi');
    expect(scrollText).toContain('Hi — what do you want to work on?');
    expect(scrollText).toContain('帮我查磁盘');
  });

  it('reconciles IMG_6539 scenario in MobileQuickConversationView with zero envelopes, zero preambles, and zero duplicate user bubbles', async () => {
    const t0 = Date.now() - 180_000;
    const localQuick = makeQuick({ id: 'q-img-6539', title: 'hi', kind: 'pi', status: 'idle', question: null });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [localQuick],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-img-6539',
      items: [
        {
          type: 'user',
          text:
            '[No Workspace Sandbox] You are running in an isolated empty sandbox directory: ~/.dudu/quick/q-img-6539/work\n' +
            '- Write any scripts, data files, or reports inside this sandbox directory.\n' +
            '- Do not modify existing code repositories or system configuration unless the user explicitly names the path and asks you to.\n' +
            '- Check personal preferences with `python3 ~/project/repos/pmlib/src/pm.py recall` if needed.\n\n' +
            'hi',
          at_ms: t0,
        },
        { type: 'text', text: 'Hi — what do you want to work on?', at_ms: t0 + 2_000 },
        {
          type: 'user',
          text: '[from pm.py cmd\n#env_01a227a31fd7_d72af66f] hi',
          at_ms: t0 + 60_000,
        },
        { type: 'text', text: 'Hi — I’m here. What should we do next?', at_ms: t0 + 62_000 },
        {
          type: 'user',
          text: '[from pm.py cmd #env_01a227b0f9b5_7d38b588] 你好',
          at_ms: t0 + 120_000,
        },
        { type: 'text', text: '你好，需要我帮你做什么？', at_ms: t0 + 122_000 },
      ],
      prompts_pending: [
        { msg_id: 'm-1', text: 'hi', ts_ms: t0 - 500 },
        { msg_id: 'm-2', text: 'hi', ts_ms: t0 + 59_500 },
        { msg_id: 'm-3', text: '你好', ts_ms: t0 + 119_500 },
      ],
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-img-6539"]') as HTMLButtonElement).click();
    });
    await flush();

    const scroll = container.querySelector('[data-testid="quick-conv-scroll"]') as HTMLElement;
    const scrollText = scroll.textContent || '';
    expect(scrollText).not.toContain('[from pm.py');
    expect(scrollText).not.toContain('#env_');
    expect(scrollText).not.toContain('[No Workspace Sandbox]');

    const userBubbles = Array.from(scroll.querySelectorAll('[data-quote-author="你"]')).map((el) =>
      (el.textContent || '').trim(),
    );
    expect(userBubbles).toEqual(['hi', 'hi', '你好']);
    expect(scrollText).toContain('你好，需要我帮你做什么？');
  });

  it('supports mobile Temp Sessions rename, All/Unlinked/By-Project filters, composer --project link, mid-chat link/unlink + handoff, project workbench entry, and 24h reminder card', async () => {
    let linkedSlug: string | null = 'project-alpha';
    const pmAlpha = {
      name: 'pm-project-alpha',
      sourceName: 'pm-project-alpha',
      slug: 'project-alpha',
      project: 'project-alpha',
      display_name: 'Project Alpha',
      repo: '/workspace/project-alpha',
      status: 'idle',
    };

    const buildState = (): PmStatePayload => ({
      home: '/workspace/ledger',
      lang: 'zh',
      capabilities: ['advisor', 'task_archive', 'quick_project_link'],
      pms: [pmAlpha],
      tasks: [],
      quick_sessions: [
        makeQuick({
          id: 'q-mob-alpha',
          title: '排查移动端滚动卡顿',
          cwd: '/workspace/ledger/quick/q-mob-alpha/work',
          project_slug: linkedSlug,
          project_name: linkedSlug ? 'Project Alpha' : null,
        }),
        makeQuick({
          id: 'q-mob-unlinked',
          title: '临时算账脚本',
          cwd: '/workspace/ledger/quick/q-mob-unlinked/work',
          project_slug: null,
          project_name: null,
          last_active_ms: Date.now() - 40_000,
        }),
      ],
      events: [],
    });

    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => buildState());
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub: string) => {
      if (sub === 'events') {
        return {
          events: [
            {
              at: '2026-12-05 10:00:00',
              at_ms: 1796482800000,
              type: 'reminder',
              by: 'harness',
              source: 'outbox',
              wake: false,
              event_key: 'outbox:project-alpha:oc-mob24h',
              card: 'oc-mob24h',
              topic: 'stale',
              priority: 'digest',
              title: '1 项搁置超过 24 小时',
              text: '- 排查移动端滚动卡顿 · 临时会话 · 搁置 28 小时',
              items: [
                {
                  item: 'quick:q-mob-alpha',
                  kind: 'quick_session',
                  quick_id: 'q-mob-alpha',
                  title: '排查移动端滚动卡顿',
                  idle_h: 28,
                },
              ],
            },
          ],
          earlier: false,
          from: 0,
          offset: 100,
        };
      }
      return {};
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-mob-alpha',
      items: [{ type: 'text', text: '已找到重绘热点。', at: '2026-12-05 10:02:00' }],
      prompts_pending: [],
    });

    const execSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args: string[]) => {
      if (args[0] === 'quick' && args[1] === 'start') {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'q-mob-created',
            session: makeQuick({
              id: 'q-mob-created',
              title: '检查布局',
              project_slug: 'project-alpha',
              project_name: 'Project Alpha',
            }),
          }),
          stderr: '',
        };
      }
      if (args[0] === 'quick' && args[1] === 'unlink') {
        linkedSlug = null;
        return { code: 0, stdout: JSON.stringify({ ok: true, id: 'q-mob-alpha', project_slug: null, unlinked: true }), stderr: '' };
      }
      if (args[0] === 'quick' && args[1] === 'handoff') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            id: 'q-mob-alpha',
            target: args.includes('library') ? 'library' : 'pm',
            project_slug: 'project-alpha',
            project_name: 'Project Alpha',
            doc: { path: 'quick/q-mob-alpha.md' },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // 1. Mobile Home entry card shows 临时会话 (not 无工作区)
    const homeQuickCard = container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement;
    expect(homeQuickCard.textContent).toContain('临时会话');
    expect(homeQuickCard.textContent).not.toContain('无工作区');

    // 2. Open Project Alpha -> sees 24h reminder card, taps Mute & Continue -> navigates to Temp Session
    await act(async () => {
      (container.querySelector('[data-testid="mobile-project-card-pm-project-alpha"]') as HTMLElement).click();
    });
    await flush();

    const remCard = container.querySelector('[data-testid="reminder-card-oc-mob24h"]') as HTMLElement;
    expect(remCard).not.toBeNull();
    expect(remCard.textContent).toContain('排查移动端滚动卡顿');

    // Tap Continue session on reminder card -> opens MobileQuickConversationView
    await act(async () => {
      (container.querySelector('[data-testid="reminder-continue-q-mob-alpha"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="mobile-quick-conversation-view"]')).not.toBeNull();

    // Verify 2-group left-aligned header + compact right action cluster
    const quickHeader = container.querySelector('[data-testid="quick-conv-header"]') as HTMLElement;
    const quickLeading = container.querySelector('[data-testid="quick-conv-header-leading"]') as HTMLElement;
    const quickActions = container.querySelector('[data-testid="quick-conv-header-actions"]') as HTMLElement;
    expect(quickHeader.children).toHaveLength(2);
    expect(quickHeader.children[0]).toBe(quickLeading);
    expect(quickHeader.children[1]).toBe(quickActions);
    expect(quickLeading.style.gap).toBe('8px');
    expect(quickActions.style.gap).toBe('6px');
    expect(quickActions.style.flexShrink).toBe('0');

    // 3. Send summary to PM from header button
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-header-send-to-pm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-handoff-confirm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'handoff', 'q-mob-alpha', '--to', 'pm', '--project', 'project-alpha']),
      null,
    );

    // 4. Open More sheet -> Save to Library
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-more-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-save-library-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-handoff-confirm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'handoff', 'q-mob-alpha', '--to', 'library', '--project', 'project-alpha']),
      null,
    );

    // 5. Back returns to Project Conversation -> open Workbench -> sees Temp Sessions section + 1-tap New Temp Session
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-back-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    const wbTempSection = container.querySelector('[data-testid="mobile-project-temp-sessions-section"]') as HTMLElement;
    expect(wbTempSection).not.toBeNull();
    expect(wbTempSection.textContent).toContain('排查移动端滚动卡顿');

    // Tap 1-tap New Temp Session -> opens MobileQuickListView with project-alpha pre-linked,
    // even when the host remembers a different (remote) quick machine from an earlier session.
    saveQuickPrefs({ machine: 'dev' }, 'host-1');
    await act(async () => {
      (container.querySelector('[data-testid="mobile-project-new-temp-session-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-list-project-pill"]')?.textContent).toContain('Project Alpha');

    // Verify All / Unlinked / By-Project filters on MobileQuickListView
    await act(async () => {
      (container.querySelector('[data-testid="quick-filter-unlinked"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-session-row-q-mob-unlinked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="quick-session-row-q-mob-alpha"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="quick-filter-by_project"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-session-row-q-mob-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="quick-session-row-q-mob-unlinked"]')).toBeNull();

    // Send new temp session with pre-selected --project project-alpha
    const composerInput = container.querySelector('[data-testid="quick-list-composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(composerInput, '检查列表虚拟化');
    });
    await act(async () => {
      (container.querySelector('[data-testid="quick-list-composer-send"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'start', '--text=检查列表虚拟化', '--project', 'project-alpha']),
      null,
    );
  });

  it('reconciles live terminal status in mobile quick conversation, renders tool card + tail status + actionable retry error bar', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [
        makeQuick({
          id: 'q-mob-syn-1',
          title: 'Mobile live status recovery',
          status: 'idle',
          terminal: '',
          pane: '',
          cwd: '/tmp/synthetic-ledger/quick/q-mob-syn-1/work',
        }),
      ],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't812',
          name: 'quick-q-mob-syn-1',
          labels: { quick: 'q-mob-syn-1', 'dudu.role': 'quick' },
          state: 'live',
          status: { state: 'working', app: 'agy' },
          cwd: '/tmp/synthetic-ledger/quick/q-mob-syn-1/work',
          argv: [],
          created_ms: Date.now(),
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          items: [
            { type: 'user', text: 'Run synthetic mobile check' },
            {
              type: 'tool',
              id: 'mcall-1',
              name: 'search_web',
              input: 'synthetic mobile query ' + 'z'.repeat(160),
            },
          ],
          prompts_pending: [],
        };
      }
      return {};
    });

    const execSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValueOnce({
        code: 1,
        stdout: '',
        stderr: 'synthetic mobile transport failure',
      })
      .mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({ ok: true }),
        stderr: '',
      });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-mob-syn-1"]') as HTMLButtonElement).click();
    });
    await flush();

    // Status badge reconciled from live terminal & working indicator shown
    const statusBadge = container.querySelector('[data-testid="quick-conv-status-badge"]');
    expect(statusBadge?.getAttribute('data-status')).toBe('working');
    expect(container.querySelector('[data-testid="quick-conv-working-indicator"]')).not.toBeNull();

    // Tool card expands with truncated ellipsis
    const toggle = container.querySelector('[data-testid="mobile-quick-tools-toggle"]') as HTMLButtonElement;
    expect(toggle?.textContent).toContain('查了 1 次网页');
    await act(async () => {
      toggle.click();
    });
    expect(container.querySelector('[data-testid="mobile-quick-tools-item-0"]')?.textContent).toContain('…');

    // Failed send preserves draft and retries cleanly via error bar Retry button
    const input = container.querySelector('[data-testid="quick-conv-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(input, 'Mobile retry text');
    });
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-send-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-conv-send-error"]')?.textContent).toContain(
      'synthetic mobile transport failure',
    );
    expect(input.value).toBe('Mobile retry text');

    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-send-error-retry"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="quick-conv-send-error"]')).toBeNull();
    expect(input.value).toBe('');
  });

  it('queues a trailing pendingRefresh on mobile when working transitions to idle during an in-flight fetch', async () => {
    let hcEventListener: ((payload: { params?: { terminals?: unknown[] } }) => void) | null = null;
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      hcEventListener = cb as (payload: { params?: { terminals?: unknown[] } }) => void;
      return () => {
        hcEventListener = null;
      };
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [
        makeQuick({
          id: 'q-mob-trailing',
          title: 'Mobile trailing refresh',
          status: 'idle',
          terminal: 't822',
          pane: 'hc:t822',
          cwd: '/tmp/synthetic-ledger/quick/q-mob-trailing/work',
        }),
      ],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't822',
          name: 'quick-q-mob-trailing',
          labels: { quick: 'q-mob-trailing' },
          state: 'live',
          status: { state: 'working', app: 'agy' },
          cwd: '/tmp/synthetic-ledger/quick/q-mob-trailing/work',
          argv: [],
          created_ms: Date.now(),
        },
      ],
      machines: [],
    });

    let resolveFirst: ((val: unknown) => void) | null = null;
    let sessionCalls = 0;
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation((sub, args = []) => {
      if (sub === 'session') {
        sessionCalls += 1;
        if (sessionCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          quick_id: args[0],
          items: [
            { type: 'user', text: 'Run synthetic mobile task' },
            { type: 'tool', id: 'mt-1', name: 'run_command', input: 'echo ok' },
            { type: 'text', text: 'Final mobile reply after trailing refresh' },
          ],
          prompts_pending: [],
        });
      }
      return Promise.resolve({});
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-q-mob-trailing"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(sessionCalls).toBe(1);
    expect(resolveFirst).not.toBeNull();

    // Flip live terminal working -> idle while fetch #1 is still in flight
    await act(async () => {
      hcEventListener?.({
        params: {
          terminals: [
            {
              address: 't822',
              name: 'quick-q-mob-trailing',
              labels: { quick: 'q-mob-trailing' },
              state: 'live',
              status: { state: 'idle', app: 'agy' },
              cwd: '/tmp/synthetic-ledger/quick/q-mob-trailing/work',
              argv: [],
              created_ms: Date.now(),
            },
          ],
        },
      });
    });
    await flush();
    expect(sessionCalls).toBe(1);

    // Resolve stale fetch #1 -> trailing fetch #2 runs immediately and renders final reply
    await act(async () => {
      resolveFirst?.({
        quick_id: 'q-mob-trailing',
        items: [
          { type: 'user', text: 'Run synthetic mobile task' },
          { type: 'tool', id: 'mt-1', name: 'run_command', input: 'echo ok' },
        ],
        prompts_pending: [],
      });
    });
    await flush();

    expect(sessionCalls).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[data-testid="quick-conv-scroll"]')?.textContent).toContain(
      'Final mobile reply after trailing refresh',
    );
  });

  it('MobileQuickConversationView stops spinner and 2.5s polling on stale idle/exited prompts_pending while preserving short post-send grace window', async () => {
    vi.useFakeTimers();
    const baseNow = 1_796_000_600_000;
    vi.setSystemTime(baseNow);
    const flushMicro = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      const staleIdle = makeQuick({
        id: 'q-mob-stale-idle',
        title: 'Mobile Stale Idle Pending',
        status: 'idle',
        terminal: 't910',
        pane: 'hc:t910',
        question: null,
        last_active_ms: baseNow - 30_000,
      });
      const exitedSess = makeQuick({
        id: 'q-mob-exited',
        title: 'Mobile Exited Terminal',
        status: 'idle',
        terminal: '',
        pane: '',
        question: null,
        last_active_ms: baseNow - 40_000,
      });
      const freshIdle = makeQuick({
        id: 'q-mob-fresh-idle',
        title: 'Mobile Fresh Grace Idle',
        status: 'idle',
        terminal: 't911',
        pane: 'hc:t911',
        question: null,
        last_active_ms: baseNow - 5_000,
      });

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/synthetic-ledger',
        lang: 'zh',
        server_now_ms: baseNow,
        pms: [],
        tasks: [],
        quick_sessions: [staleIdle, exitedSess, freshIdle],
        events: [],
      });
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: [
          {
            address: 't910',
            name: 'quick-q-mob-stale-idle',
            labels: { quick: 'q-mob-stale-idle' },
            state: 'live',
            status: { state: 'idle', app: 'agy' },
            cwd: '/tmp/synthetic-ledger/quick/q-mob-stale-idle/work',
            argv: [],
            created_ms: baseNow - 120_000,
          },
          {
            address: 't911',
            name: 'quick-q-mob-fresh-idle',
            labels: { quick: 'q-mob-fresh-idle' },
            state: 'live',
            status: { state: 'idle', app: 'agy' },
            cwd: '/tmp/synthetic-ledger/quick/q-mob-fresh-idle/work',
            argv: [],
            created_ms: baseNow - 120_000,
          },
        ],
        machines: [],
      });

      const callsByQid: Record<string, number> = {};
      vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation((sub, args = []) => {
        if (sub === 'session') {
          const qid = args[0] || '';
          callsByQid[qid] = (callsByQid[qid] || 0) + 1;
          if (qid === 'q-mob-stale-idle') {
            return Promise.resolve({
              quick_id: qid,
              items: [
                { type: 'user', text: 'Ask synthetic question', at_ms: baseNow - 10_000 },
                { type: 'text', text: 'Completed reply', at_ms: baseNow - 2_000 },
              ],
              // Superseded by newer assistant reply even though < 15s old
              prompts_pending: [{ msg_id: 'm-sup', text: '1', ts_ms: baseNow - 5_000 }],
            });
          }
          if (qid === 'q-mob-exited') {
            return Promise.resolve({
              quick_id: qid,
              items: [{ type: 'user', text: 'Before exit', at_ms: baseNow - 30_000 }],
              prompts_pending: [{ msg_id: 'm-dead', text: '1', ts_ms: baseNow - 2_000 }],
            });
          }
          if (qid === 'q-mob-fresh-idle') {
            return Promise.resolve({
              quick_id: qid,
              items: [
                { type: 'user', text: 'Earlier prompt', at_ms: baseNow - 60_000 },
                { type: 'text', text: 'Earlier reply', at_ms: baseNow - 50_000 },
              ],
              prompts_pending: [{ msg_id: 'm-fresh', text: 'Fresh follow-up', ts_ms: baseNow - 2_000 }],
            });
          }
        }
        return Promise.resolve({});
      });

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <MobileShell />
          </AppProvider>,
        );
      });
      await flushMicro();

      // Open Temp Sessions list
      await act(async () => {
        (container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement).click();
      });
      await flushMicro();

      // 1. Open stale/superseded idle session -> NO spinner, ZERO 2.5s polls
      await act(async () => {
        (container.querySelector('[data-testid="quick-session-row-q-mob-stale-idle"]') as HTMLButtonElement).click();
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="quick-conv-working-indicator"]')).toBeNull();
      const staleCalls = callsByQid['q-mob-stale-idle'] || 0;
      expect(staleCalls).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-mob-stale-idle']).toBe(staleCalls);

      // Go back and open exited session -> NO spinner, ZERO 2.5s polls
      await act(async () => {
        (container.querySelector('[data-testid="quick-conv-back-btn"]') as HTMLButtonElement).click();
      });
      await flushMicro();
      await act(async () => {
        (container.querySelector('[data-testid="quick-session-row-q-mob-exited"]') as HTMLButtonElement).click();
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="quick-conv-working-indicator"]')).toBeNull();
      const exitedCalls = callsByQid['q-mob-exited'] || 0;
      expect(exitedCalls).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-mob-exited']).toBe(exitedCalls);

      // Go back and open fresh idle session (<15s) -> shows waiting spinner, polls, then exits after grace window
      vi.setSystemTime(baseNow);
      await act(async () => {
        (container.querySelector('[data-testid="quick-conv-back-btn"]') as HTMLButtonElement).click();
      });
      await flushMicro();
      await act(async () => {
        (container.querySelector('[data-testid="quick-session-row-q-mob-fresh-idle"]') as HTMLButtonElement).click();
      });
      await flushMicro();
      const indicator = container.querySelector('[data-testid="quick-conv-working-indicator"]');
      expect(indicator).not.toBeNull();
      expect(indicator?.textContent).toContain('正在等待 Agent 接收并响应');

      const beforePoll = callsByQid['q-mob-fresh-idle'] || 0;
      await act(async () => {
        vi.advanceTimersByTime(2_600);
      });
      await flushMicro();
      expect((callsByQid['q-mob-fresh-idle'] || 0)).toBeGreaterThan(beforePoll);

      // Expire grace window -> spinner disappears and 2.5s polling stops
      await act(async () => {
        vi.advanceTimersByTime(QUICK_IDLE_PENDING_GRACE_MS);
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="quick-conv-working-indicator"]')).toBeNull();
      const afterGrace = callsByQid['q-mob-fresh-idle'] || 0;
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-mob-fresh-idle']).toBe(afterGrace);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports image upload, iPad paste/drop, thumbnail preview/remove, lightbox zoom, and user bubble image rendering across Mobile Quick views (local & remote SSH)', async () => {
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const remoteQuick = makeQuick({
      id: 'dev/q-mob-img',
      sourceId: 'q-mob-img',
      machine: 'dev',
      title: 'Mobile Remote Image Quick',
      cwd: '/home/dev/.dudu/quick/q-mob-img/work',
      terminal: '',
      pane: '',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [remoteQuick],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: 'dev',
          target: 'dev',
          id: 'dev',
          host: 'dev',
          version: '1.0',
          state: 'connected',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          items: [
            {
              type: 'user',
              text: '手机端看图\n\n[Attachments]\n- /home/dev/.dudu/quick/q-mob-img/attachments/remote-shot.png',
              at: '2026-12-07 10:20:00',
            },
          ],
          prompts_pending: [],
        };
      }
      return {};
    });
    vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      dataBase64: tinyPngB64,
      mime: 'image/png',
      bytes: 68,
    });
    vi.spyOn(tauriBridge, 'uploadBrowserFile').mockImplementation(async (file) => ({
      path: `/tmp/synthetic-ledger/tmp/attachments/${file.name}`,
      name: file.name,
      bytes: file.size || 200,
      isImage: true,
    }));
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"id":"q-new-img"}', stderr: '' });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // 1. MobileHomeView quick-dispatch sheet: allows image-only send with thumbnail preview
    await act(async () => {
      (container.querySelector('[data-testid="inbox-quick-composer-pill"]') as HTMLButtonElement).click();
    });
    await flush();

    const dispatchInput = container.querySelector(
      '[data-testid="quick-dispatch-file-input"]',
    ) as HTMLInputElement;
    expect(dispatchInput).not.toBeNull();
    const dispatchImg = new File(['disp-png'], 'dispatch-shot.png', { type: 'image/png' });
    Object.defineProperty(dispatchInput, 'files', { value: [dispatchImg], configurable: true });
    await act(async () => {
      dispatchInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-testid="quick-staged-attachment-dispatch-shot.png"]')).not.toBeNull();
    const dispatchSendBtn = container.querySelector(
      '[data-testid="inbox-quick-dispatch-send"]',
    ) as HTMLButtonElement;
    expect(dispatchSendBtn.disabled).toBe(false);

    // Close quick-dispatch sheet via Escape or backdrop and navigate into Quick List -> Remote Quick Conversation
    await act(async () => {
      dispatchSendBtn.click();
    });
    await flush();
    const startCall = pmExecSpy.mock.calls.find(
      (c) => Array.isArray(c[0]) && c[0][0] === 'quick' && c[0][1] === 'start',
    );
    expect(startCall).toBeDefined();
    expect(startCall?.[0]).toContain('--attachment');
    expect(startCall?.[0]).toContain('/tmp/synthetic-ledger/tmp/attachments/dispatch-shot.png');
    expect(startCall?.[0]).toContain('--text=请查看附件');

    // Navigate back to Quick List and open remote quick session
    const backBtn = container.querySelector('[data-testid="quick-conv-back-btn"]') as HTMLButtonElement | null;
    if (backBtn) {
      await act(async () => {
        backBtn.click();
      });
      await flush();
    }
    const entryCard = container.querySelector('[data-testid="mobile-quick-entry-card"]') as HTMLButtonElement | null;
    if (entryCard) {
      await act(async () => {
        entryCard.click();
      });
      await flush();
    }
    await act(async () => {
      (container.querySelector('[data-testid="quick-session-row-dev/q-mob-img"]') as HTMLButtonElement).click();
    });
    await flush();

    // 2. MobileQuickConversationView renders existing remote user bubble image thumbnail & opens lightbox
    const remoteThumb = container.querySelector(
      '[data-testid="quick-user-image-remote-shot.png"]',
    ) as HTMLButtonElement;
    expect(remoteThumb).not.toBeNull();
    await act(async () => {
      remoteThumb.click();
    });
    await flush();
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();

    // 3. iPad clipboard paste (⌘V) into MobileQuickConversationView composer + one-click remove
    const convInput = container.querySelector('[data-testid="quick-conv-input"]') as HTMLTextAreaElement;
    const ipadPasteFile = new File(['ipad-png'], 'ipad-paste.png', { type: 'image/png' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: {
        files: [ipadPasteFile],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => ipadPasteFile }],
        getData: () => '',
      },
    });
    await act(async () => {
      convInput.dispatchEvent(pasteEv);
    });
    await flush();

    expect(container.querySelector('[data-testid="quick-staged-attachment-ipad-paste.png"]')).not.toBeNull();

    // Send on remote SSH machine ('dev') -> pmExec passes machine='dev' and --attachment
    pmExecSpy.mockClear();
    await act(async () => {
      (container.querySelector('[data-testid="quick-conv-send-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalled();
    const remoteSendCall = pmExecSpy.mock.calls[0];
    expect(remoteSendCall?.[0]).toContain('--attachment');
    expect(remoteSendCall?.[0]).toContain('/tmp/synthetic-ledger/tmp/attachments/ipad-paste.png');
    expect(remoteSendCall?.[0]).not.toContain('--async');
    expect(remoteSendCall?.[1]).toBe('dev');
    // Optimistic bubble renders the uploaded image thumbnail immediately
    expect(container.querySelector('[data-testid="quick-user-image-ipad-paste.png"]')).not.toBeNull();
  });
});
