// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../../App';
import { AppProvider } from '../../../state/AppContext';
import tauriBridge from '../../../bridge/tauri';
import type { PmStatePayload, QuickSessionRecord } from '../../../bridge/types';
import { QUICK_IDLE_PENDING_GRACE_MS } from '../../../domain';
import { QuickStreamTailStatus } from '../QuickFeedback';
import { SideChatTabView } from '../../split/SideChatTabView';
import { ImageLightboxModal } from '../../modals/ImageLightboxModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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
    id: 'q-91c4',
    title: 'Export 7d token savings CSV',
    title_source: 'auto',
    status: 'idle',
    profile: '',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    terminal: 't2c8',
    pane: 'hc:t2c8',
    cwd: '/Users/user/.dudu/quick/q-91c4/work',
    turn_count: 2,
    scratch_files_count: 2,
    context_tokens: 19_000,
    created_at: '2026-11-29 00:10:00',
    updated_at: '2026-11-29 00:15:00',
    last_active_ms: Date.now() - 30_000,
    archived_at: null,
    promoted_to: null,
    ...overrides,
  };
}

describe('Desktop Quick Agents Sidebar & Workspace', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof globalThis.ResizeObserver;
    }
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);

    const statePayload: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          status: 'idle',
          kind: 'claude',
          model: 'opus',
        },
      ],
      tasks: [],
      quick_sessions: [
        makeQuick({ id: 'q-91c4', title: 'Export 7d token savings CSV' }),
        makeQuick({ id: 'q-8f3k', title: 'Check Docker disk', status: 'working' }),
      ],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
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
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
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

  it('renders single-line compact sidebar entry (D3), supports Cmd+Shift+N, multi-tab switching, scratch file preview, and promote', async () => {
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          scratch_files_count: 2,
          items: [
            { type: 'user', text: 'Analyze token-usage-v1.db', at: '2026-11-29 00:10:00' },
            { type: 'text', text: 'Exported `cache_savings_7d.csv`.', at: '2026-11-29 00:12:00' },
          ],
        };
      }
      if (sub === 'files' && args.includes('--read')) {
        return {
          id: args[0],
          path: 'cache_savings_7d.csv',
          size: 1800,
          binary: false,
          text: 'date,model,tokens\n2026-11-28,claude-opus,4.12M',
        };
      }
      if (sub === 'files') {
        return {
          id: args[0],
          files: [{ path: 'cache_savings_7d.csv', size: 1800 }],
        };
      }
      return {};
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[1] === 'start') {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'q-new-1',
            session: makeQuick({ id: 'q-new-1', title: 'New quick question', status: 'working' }),
          }),
          stderr: '',
        };
      }
      if (args[1] === 'promote') {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, id: 'q-91c4', slug: 'token-savings' }),
          stderr: '',
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    // Compact D3 single-line entry exists in sidebar
    const sidebarRow = container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement;
    expect(sidebarRow).not.toBeNull();

    // Click sidebar entry -> enters QuickWorkspaceView with top tabs
    await act(async () => {
      sidebarRow.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="desktop-quick-workspace"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-quick-tabs"]')).not.toBeNull();
    const tab91c4 = container.querySelector('[data-testid="desktop-quick-tab-q-91c4"]') as HTMLButtonElement;
    expect(tab91c4).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-quick-tab-q-8f3k"]')).not.toBeNull();

    // Switch tab from auto-focused working session q-8f3k to q-91c4
    await act(async () => {
      tab91c4.click();
    });
    await flush();

    // Toggle right unified SplitWorkbench Files tab
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-files-toggle"]') as HTMLButtonElement).click();
    });
    await flush();
    const splitAside = container.querySelector('[data-testid="split-workbench-aside"]') as HTMLElement;
    expect(splitAside).not.toBeNull();
    expect(splitAside.dataset.panelOpen).toBe('true');
    expect(container.querySelector('[data-testid="files-tab-view"]')).not.toBeNull();

    // Promote button opens Promote modal
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-promote-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="promote-submit-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['quick', 'promote', 'q-91c4', '--name', 'Export 7d token savings CSV', '--json'],
      null,
    );

    // Cmd+Shift+N opens New Quick Agent composer from anywhere
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'n', metaKey: true, shiftKey: true, bubbles: true }),
      );
    });
    await flush();

    const newInput = container.querySelector('[data-testid="desktop-quick-new-input"]') as HTMLTextAreaElement;
    expect(newInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(newInput, 'Compare Kafka vs K2');
    });
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-new-send"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'start', '--text=Compare Kafka vs K2']),
      null,
    );

    // Switch back to q-91c4 and verify failed archive surfaces explicit error banner
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-tab-q-91c4"]') as HTMLButtonElement).click();
    });
    await flush();

    pmExecSpy.mockResolvedValueOnce({
      code: 1,
      stdout: '',
      stderr: 'Cannot archive active quick session',
    });

    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-more-btn"]') as HTMLButtonElement).click();
    });
    const archiveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /归档|Archive/.test(b.textContent || ''),
    ) as HTMLButtonElement;
    expect(archiveBtn).toBeDefined();
    await act(async () => {
      archiveBtn.click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(['quick', 'archive', 'q-91c4', '--json'], null);
    const desktopErr = container.querySelector('[data-testid="desktop-quick-action-error"]');
    expect(desktopErr?.textContent).toContain('Cannot archive active quick session');
  });

  it('strips pm.py delivery envelope and sandbox preamble in desktop quick user bubbles while preserving annotated quotes', async () => {
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          scratch_files_count: 0,
          items: [
            {
              type: 'user',
              text:
                '【无工作区沙箱】你当前运行在独立空沙箱目录：/Users/user/.dudu/quick/q-91c4/work\n' +
                '- 生成的脚本、临时数据与报告请直接写在该沙箱目录内。\n\n' +
                '导出最近 7 天 CSV',
              at: '2026-11-29 00:10:00',
            },
            { type: 'text', text: '第一段\n\n第二段', at: '2026-11-29 00:11:00' },
            {
              type: 'user',
              text:
                '[from pm.py cmd #env_01a227a31fd7_d72af66f] > [↩ Assistant](quote:a:1)\n> 第一段\n\n改一下表头\n\n' +
                '> [↩ Assistant](quote:a:1)\n> 第二段\n\n补上总计\n\n---\n\n谢谢',
              at: '2026-11-29 00:12:00',
            },
          ],
          prompts_pending: [],
        };
      }
      return {};
    });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
    });
    await flush();

    const workspaceText = container.querySelector('[data-testid="desktop-quick-workspace"]')?.textContent || '';
    expect(workspaceText).not.toContain('【无工作区沙箱】');
    expect(workspaceText).not.toContain('[from pm.py');
    expect(workspaceText).not.toContain('#env_01a227a31fd7_d72af66f');
    expect(workspaceText).toContain('导出最近 7 天 CSV');
    expect(workspaceText).toContain('改一下表头');
    expect(workspaceText).toContain('补上总计');
    expect(workspaceText).toContain('谢谢');
  });

  it('supports Temp Sessions rename, All/Unlinked/By-Project filtering, project link/unlink, lightweight handoff, project sidebar/workbench entry, and 24h reminder card', async () => {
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
          id: 'q-alpha-1',
          title: '排查接口超时',
          cwd: '/workspace/ledger/quick/q-alpha-1/work',
          project_slug: linkedSlug,
          project_name: linkedSlug ? 'Project Alpha' : null,
        }),
        makeQuick({
          id: 'q-unlinked-1',
          title: '临时写解析脚本',
          cwd: '/workspace/ledger/quick/q-unlinked-1/work',
          project_slug: null,
          project_name: null,
          last_active_ms: Date.now() - 60_000,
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
              event_key: 'outbox:project-alpha:oc-stale01',
              card: 'oc-stale01',
              topic: 'stale',
              priority: 'digest',
              title: '1 项搁置超过 24 小时',
              text: '- 排查接口超时 · 临时会话 · 搁置 26 小时',
              items: [
                {
                  item: 'quick:q-alpha-1',
                  kind: 'quick_session',
                  quick_id: 'q-alpha-1',
                  title: '排查接口超时',
                  idle_h: 26,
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
      quick_id: 'q-alpha-1',
      scratch_files_count: 0,
      items: [{ type: 'text', text: '已定位到慢查询。', at: '2026-12-05 10:05:00' }],
      prompts_pending: [],
    });

    const execSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args: string[]) => {
      if (args[0] === 'quick' && args[1] === 'start') {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'q-new-alpha',
            session: makeQuick({
              id: 'q-new-alpha',
              title: '新建关联会话',
              project_slug: 'project-alpha',
              project_name: 'Project Alpha',
            }),
          }),
          stderr: '',
        };
      }
      if (args[0] === 'quick' && args[1] === 'unlink') {
        linkedSlug = null;
        return { code: 0, stdout: JSON.stringify({ ok: true, id: 'q-alpha-1', project_slug: null, unlinked: true }), stderr: '' };
      }
      if (args[0] === 'quick' && args[1] === 'link') {
        linkedSlug = 'project-alpha';
        return { code: 0, stdout: JSON.stringify({ ok: true, id: 'q-alpha-1', project_slug: 'project-alpha', project_name: 'Project Alpha' }), stderr: '' };
      }
      if (args[0] === 'quick' && args[1] === 'handoff') {
        if (args.includes('library')) {
          return { code: 0, stdout: JSON.stringify({ ok: true, id: 'q-alpha-1', target: 'library', project_slug: 'project-alpha', doc: { path: 'quick/q-alpha-1.md' } }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, id: 'q-alpha-1', target: 'pm', project_slug: 'project-alpha', project_name: 'Project Alpha', msg_id: 'h-1' }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    // 1. Sidebar renamed to 临时会话 and nests project-linked temp sessions under active project
    const sidebarQuickRow = container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement;
    expect(sidebarQuickRow.textContent).toContain('临时会话');
    expect(sidebarQuickRow.textContent).not.toContain('无工作区');

    await act(async () => {
      (container.querySelector('[data-testid="sidebar-pm-row-pm-project-alpha"]') as HTMLElement).click();
    });
    await flush();

    const sidebarProjectTemps = container.querySelector(
      '[data-testid="sidebar-project-temp-sessions-pm-project-alpha"]',
    ) as HTMLElement;
    expect(sidebarProjectTemps).not.toBeNull();
    expect(sidebarProjectTemps.textContent).toContain('排查接口超时');

    // 2. 24h Outbox Reminder Card renders in project conversation with Snooze / Archive / Mute / Continue
    const reminderCard = container.querySelector('[data-testid="reminder-card-oc-stale01"]') as HTMLElement;
    expect(reminderCard).not.toBeNull();
    expect(reminderCard.textContent).toContain('1 项搁置超过 24 小时');
    expect(reminderCard.textContent).toContain('排查接口超时');

    await act(async () => {
      (container.querySelector('[data-testid="reminder-snooze-quick:q-alpha-1"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      ['outbox', 'snooze', '--item', 'quick:q-alpha-1', '--for', '1d', '--project', 'project-alpha', '--json'],
      null,
    );

    // 3. Click + New Temp Session from project sidebar -> pre-selects project-alpha and sends --project project-alpha
    await act(async () => {
      (container.querySelector('[data-testid="sidebar-project-new-temp-pm-project-alpha"]') as HTMLButtonElement).click();
    });
    await flush();

    const projSelect = container.querySelector('[data-testid="desktop-quick-new-project"]') as HTMLSelectElement;
    expect(projSelect.value).toBe('project-alpha');

    // Verify All / Unlinked / By-Project filters
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-filter-unlinked"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="desktop-quick-list-row-q-unlinked-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-quick-list-row-q-alpha-1"]')).toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-filter-by_project"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="desktop-quick-list-row-q-alpha-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-quick-list-row-q-unlinked-1"]')).toBeNull();

    // Start new temp session with --project project-alpha
    const newInput = container.querySelector('[data-testid="desktop-quick-new-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(newInput, '分析索引命中率');
    });
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-new-send"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'start', '--text=分析索引命中率', '--project', 'project-alpha']),
      null,
    );

    // 4. Open q-alpha-1 -> lightweight Send to PM + Save to Library + Unlink/Link
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-tab-q-alpha-1"]') as HTMLElement).click();
    });
    await flush();

    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-send-to-pm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-handoff-confirm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'handoff', 'q-alpha-1', '--to', 'pm', '--project', 'project-alpha']),
      null,
    );
    expect(container.querySelector('[data-testid="desktop-quick-action-notice"]')?.textContent).toContain('Project Alpha');

    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-save-library-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-handoff-confirm-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['quick', 'handoff', 'q-alpha-1', '--to', 'library', '--project', 'project-alpha']),
      null,
    );

    // Unlink then re-link in header popover
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-project-chip"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-unlink-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledWith(['quick', 'unlink', 'q-alpha-1', '--json'], null);
  });

  it('reconciles live terminal status, renders tool card with ellipsis/expand, shows tail feedback instead of blank void, and supports retry on send failure', async () => {
    const longSyntheticCmd = `echo "${'synthetic-arg-'.repeat(20)}"`;
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [
        makeQuick({
          id: 'q-syn-live',
          title: 'Synthetic live terminal recovery',
          status: 'idle',
          terminal: '',
          pane: '',
          cwd: '/tmp/synthetic-ledger/quick/q-syn-live/work',
        }),
        makeQuick({
          id: 'q-syn-tools-only',
          title: 'Synthetic tools-only idle turn',
          status: 'idle',
          terminal: '',
          pane: '',
          cwd: '/tmp/synthetic-ledger/quick/q-syn-tools-only/work',
        }),
      ],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't701',
          name: 'quick-q-syn-live',
          labels: { quick: 'q-syn-live', 'dudu.role': 'quick' },
          state: 'live',
          status: { state: 'working', app: 'agy' },
          cwd: '/tmp/synthetic-ledger/quick/q-syn-live/work',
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
          scratch_files_count: 0,
          items: [
            { type: 'user', text: 'Run synthetic diagnostics', at: '2026-12-06 09:00:00' },
            {
              type: 'tool',
              id: 'call-1',
              name: 'run_command',
              input: longSyntheticCmd,
              output: 'synthetic-ok-output',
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
        stderr: 'herdr-core unreachable (synthetic socket error)',
      })
      .mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({ ok: true }),
        stderr: '',
      });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    // Open Quick Workspace -> auto-selects q-syn-live
    await act(async () => {
      (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
    });
    await flush();

    // Live terminal reconciliation flips status badge to working + shows working tail indicator
    const badge = container.querySelector('[data-testid="desktop-quick-status-badge"]');
    expect(badge?.getAttribute('data-status')).toBe('working');
    expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).not.toBeNull();

    // Expand tool card -> verifies ellipsis truncation and per-call detail expansion
    const toolsToggle = container.querySelector('[data-testid="desktop-quick-tools-toggle"]') as HTMLButtonElement;
    expect(toolsToggle).not.toBeNull();
    expect(toolsToggle.textContent).toContain('跑了 1 条命令');
    await act(async () => {
      toolsToggle.click();
    });
    const toolRow = container.querySelector('[data-testid="desktop-quick-tools-item-0"]');
    expect(toolRow?.textContent).toContain('…');
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-tools-item-expand-0"]') as HTMLButtonElement).click();
    });
    expect(toolRow?.textContent).toContain('synthetic-ok-output');

    // Follow-up failure preserves draft and provides inline Retry button
    const replyInput = container.querySelector('[data-testid="desktop-quick-reply-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(replyInput, 'Synthetic follow-up');
    });
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-reply-send"]') as HTMLButtonElement).click();
    });
    await flush();

    const errBar = container.querySelector('[data-testid="desktop-quick-reply-error"]');
    expect(errBar?.textContent).toContain('synthetic socket error');
    expect(replyInput.value).toBe('Synthetic follow-up');

    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-reply-error-retry"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="desktop-quick-reply-error"]')).toBeNull();
    expect(replyInput.value).toBe('');

    // Switch to idle tools-only session -> shows quiet end-of-turn status note instead of blank void
    await act(async () => {
      (container.querySelector('[data-testid="desktop-quick-tab-q-syn-tools-only"]') as HTMLElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="desktop-quick-tools-only-note"]')?.textContent).toContain(
      '本轮执行了 1 次工具',
    );
  });

  it('queues a trailing pendingRefresh when working transitions to idle while a silent session fetch is in flight', async () => {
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
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [
        makeQuick({
          id: 'q-syn-trailing',
          title: 'Trailing refresh regression',
          status: 'idle',
          terminal: 't711',
          pane: 'hc:t711',
          cwd: '/tmp/synthetic-ledger/quick/q-syn-trailing/work',
        }),
      ],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't711',
          name: 'quick-q-syn-trailing',
          labels: { quick: 'q-syn-trailing' },
          state: 'live',
          status: { state: 'working', app: 'agy' },
          cwd: '/tmp/synthetic-ledger/quick/q-syn-trailing/work',
          argv: [],
          created_ms: Date.now(),
        },
      ],
      machines: [],
    });

    let resolveInFlight: ((val: unknown) => void) | null = null;
    let sessionCalls = 0;
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation((sub, args = []) => {
      if (sub === 'session') {
        sessionCalls += 1;
        if (sessionCalls === 1) {
          return new Promise((resolve) => {
            resolveInFlight = resolve;
          });
        }
        return Promise.resolve({
          quick_id: args[0],
          items: [
            { type: 'user', text: 'Run synthetic check' },
            { type: 'tool', id: 'tc-1', name: 'run_command', input: 'echo ok' },
            { type: 'text', text: 'Final desktop reply after trailing refresh' },
          ],
          prompts_pending: [],
        });
      }
      return Promise.resolve({});
    });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    // Open Quick Workspace -> starts initial fetch #1 (still in-flight!)
    await act(async () => {
      (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
    });
    await flush();
    expect(sessionCalls).toBe(1);
    expect(resolveInFlight).not.toBeNull();

    // While fetch #1 is STILL in flight, live terminal flips from working -> idle
    await act(async () => {
      hcEventListener?.({
        params: {
          terminals: [
            {
              address: 't711',
              name: 'quick-q-syn-trailing',
              labels: { quick: 'q-syn-trailing' },
              state: 'live',
              status: { state: 'idle', app: 'agy' },
              cwd: '/tmp/synthetic-ledger/quick/q-syn-trailing/work',
              argv: [],
              created_ms: Date.now(),
            },
          ],
        },
      });
    });
    await flush();
    // Still single-flight: fetch #2 must NOT overlap fetch #1, but pendingRefresh is queued
    expect(sessionCalls).toBe(1);

    // Resolve stale fetch #1 (contains only tool call, no final text yet)
    await act(async () => {
      resolveInFlight?.({
        quick_id: 'q-syn-trailing',
        items: [
          { type: 'user', text: 'Run synthetic check' },
          { type: 'tool', id: 'tc-1', name: 'run_command', input: 'echo ok' },
        ],
        prompts_pending: [],
      });
    });
    await flush();

    // Queued trailing fetch #2 fires immediately on completion and renders the final reply!
    expect(sessionCalls).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[data-testid="desktop-quick-stream"]')?.textContent).toContain(
      'Final desktop reply after trailing refresh',
    );
  });

  it('Desktop QuickWorkspaceView and SideChatTabView stop spinner and 2.5s polling on stale idle/exited prompts_pending, while preserving short post-send grace window', async () => {
    vi.useFakeTimers();
    const baseNow = 1_796_000_500_000;
    vi.setSystemTime(baseNow);
    const flushMicro = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      // 1. Direct guard on QuickStreamTailStatus: error/archived never render waiting spinner
      await act(async () => {
        root = createRoot(container);
        root.render(
          <div>
            <QuickStreamTailStatus status="error" pendingDelivery={true} lang="zh" />
            <QuickStreamTailStatus status="archived" pendingDelivery={true} lang="zh" />
          </div>,
        );
      });
      expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();
      expect(container.querySelector('[data-testid="desktop-quick-error-notice"]')).not.toBeNull();

      // Working state renders a quiet borderless inline indicator with breathing-dots and NO duplicate stop button
      await act(async () => {
        root?.render(
          <QuickStreamTailStatus status="working" lang="zh" onStop={() => {}} />,
        );
      });
      const workingInd = container.querySelector(
        '[data-testid="desktop-quick-working-indicator"]',
      ) as HTMLElement;
      expect(workingInd).not.toBeNull();
      expect(workingInd.querySelector('.breathing-dots')).not.toBeNull();
      expect(workingInd.style.border).toBe('');
      expect(container.querySelector('[data-testid="desktop-quick-tail-stop-btn"]')).toBeNull();

      await act(async () => {
        root?.unmount();
        root = null;
      });

      // 2. Desktop QuickWorkspaceView: live idle terminal with stale swallowed prompt -> no spinner, no 2.5s poll
      const staleSession = makeQuick({
        id: 'q-syn-stale-idle',
        title: 'Synthetic Idle Stale Pending',
        status: 'idle',
        terminal: 't730',
        pane: 'hc:t730',
        last_active_ms: baseNow - 1_000,
      });
      const exitedSession = makeQuick({
        id: 'q-syn-exited',
        title: 'Synthetic Exited Terminal',
        status: 'idle',
        terminal: '',
        pane: '',
        last_active_ms: baseNow - 2_000,
      });
      const freshSession = makeQuick({
        id: 'q-syn-fresh-idle',
        title: 'Synthetic Fresh Grace Idle',
        status: 'idle',
        terminal: 't731',
        pane: 'hc:t731',
        last_active_ms: baseNow - 3_000,
      });

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/synthetic-ledger',
        lang: 'zh',
        server_now_ms: baseNow,
        pms: [],
        tasks: [],
        quick_sessions: [staleSession, exitedSession, freshSession],
        events: [],
      });
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: [
          {
            address: 't730',
            name: 'quick-q-syn-stale-idle',
            labels: { quick: 'q-syn-stale-idle' },
            state: 'live',
            status: { state: 'idle', app: 'agy' },
            cwd: '/tmp/synthetic-ledger/quick/q-syn-stale-idle/work',
            argv: [],
            created_ms: baseNow - 120_000,
          },
          {
            address: 't731',
            name: 'quick-q-syn-fresh-idle',
            labels: { quick: 'q-syn-fresh-idle' },
            state: 'live',
            status: { state: 'idle', app: 'agy' },
            cwd: '/tmp/synthetic-ledger/quick/q-syn-fresh-idle/work',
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
          if (qid === 'q-syn-stale-idle') {
            return Promise.resolve({
              quick_id: qid,
              items: [
                { type: 'user', text: 'Run synthetic check', at_ms: baseNow - 90_000 },
                { type: 'text', text: 'Done.', at_ms: baseNow - 80_000 },
              ],
              prompts_pending: [{ msg_id: 'm-stale', text: '1', ts_ms: baseNow - 60_000 }],
            });
          }
          if (qid === 'q-syn-exited') {
            return Promise.resolve({
              quick_id: qid,
              items: [{ type: 'user', text: 'Before crash', at_ms: baseNow - 20_000 }],
              prompts_pending: [{ msg_id: 'm-exited-recent', text: '1', ts_ms: baseNow - 2_000 }],
            });
          }
          if (qid === 'q-syn-fresh-idle') {
            return Promise.resolve({
              quick_id: qid,
              items: [
                { type: 'user', text: 'Prev turn', at_ms: baseNow - 60_000 },
                { type: 'text', text: 'Prev reply', at_ms: baseNow - 50_000 },
              ],
              prompts_pending: [{ msg_id: 'm-fresh', text: 'new prompt', ts_ms: baseNow - 2_000 }],
            });
          }
        }
        return Promise.resolve({});
      });

      await act(async () => {
        root = createRoot(container);
        root.render(<App />);
      });
      await flushMicro();

      await act(async () => {
        (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
      });
      await flushMicro();
      await act(async () => {
        (container.querySelector('[data-testid="desktop-quick-tab-q-syn-stale-idle"]') as HTMLElement)?.click();
      });
      await flushMicro();

      // Stale idle prompt: NO waiting spinner and ZERO 2.5s polls after initial load
      expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();
      const staleInitialCalls = callsByQid['q-syn-stale-idle'] || 0;
      expect(staleInitialCalls).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-syn-stale-idle']).toBe(staleInitialCalls);

      // Switch to exited terminal with recent prompt: NO spinner and ZERO 2.5s polls
      await act(async () => {
        (container.querySelector('[data-testid="desktop-quick-tab-q-syn-exited"]') as HTMLElement).click();
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();
      const exitedInitialCalls = callsByQid['q-syn-exited'] || 0;
      expect(exitedInitialCalls).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-syn-exited']).toBe(exitedInitialCalls);

      // Switch to fresh idle prompt (<15s, no later reply): shows waiting spinner and polls, then auto-exits after grace
      vi.setSystemTime(baseNow);
      await act(async () => {
        (container.querySelector('[data-testid="desktop-quick-tab-q-syn-fresh-idle"]') as HTMLElement).click();
      });
      await flushMicro();
      const freshIndicator = container.querySelector('[data-testid="desktop-quick-working-indicator"]');
      expect(freshIndicator).not.toBeNull();
      expect(freshIndicator?.textContent).toContain('正在等待 Agent 接收并响应');

      const beforePollCalls = callsByQid['q-syn-fresh-idle'] || 0;
      await act(async () => {
        vi.advanceTimersByTime(2_600);
      });
      await flushMicro();
      expect((callsByQid['q-syn-fresh-idle'] || 0)).toBeGreaterThan(beforePollCalls);

      // Advance past remaining grace window -> spinner disappears and polling stops
      await act(async () => {
        vi.advanceTimersByTime(QUICK_IDLE_PENDING_GRACE_MS);
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();
      const settledCalls = callsByQid['q-syn-fresh-idle'] || 0;
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-syn-fresh-idle']).toBe(settledCalls);

      await act(async () => {
        root?.unmount();
        root = null;
      });

      // 3. SideChatTabView: stale idle prompt -> no waiting spinner and no 2.5s polling
      vi.setSystemTime(baseNow);
      callsByQid['q-syn-stale-idle'] = 0;
      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <SideChatTabView
              tab={{
                id: 'side-chat-1',
                key: 'side-chat-1',
                kind: 'side-chat',
                title: 'Side Chat',
                pinned: false,
                lastActiveAt: baseNow,
                payload: { quickId: 'q-syn-stale-idle' },
              }}
            />
          </AppProvider>,
        );
      });
      await flushMicro();
      expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();
      const sideInitialCalls = callsByQid['q-syn-stale-idle'] || 0;
      expect(sideInitialCalls).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      await flushMicro();
      expect(callsByQid['q-syn-stale-idle']).toBe(sideInitialCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders right sandbox .md as rich HTML (tables/headings/blockquotes/code/links), toggles Preview/Source, opens chat file:// links in right workbench, keeps Copy non-wrapping, supports drag-resize persistence, and renders full long Markdown replies', async () => {
    const storageMap = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => {
        storageMap.clear();
      },
      key: (i: number) => [...storageMap.keys()][i] ?? null,
      get length() {
        return storageMap.size;
      },
    };
    const origLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      value: localStorageStub,
      configurable: true,
    });

    try {
      const sandboxDir = '/tmp/synthetic-ledger/quick/q-parity-1/work';
      const sandboxDocPath = `${sandboxDir}/pm-review-flywheel.md`;
      const projectPyPath = '/tmp/synthetic-repos/pmlib/src/pmlib/review/review.py';
      const sandboxDocMarkdown = [
        '# PM + Review 数据飞轮设计稿',
        '',
        '> **目标**：零额外 PM 唤醒、零前台额外工具轮次。',
        '',
        '## 0. 第一性原理诊断',
        '',
        '| # | 断环位置 | 现状机制 |',
        '| :--- | :--- | :--- |',
        `| **1** | 审查结论 1-bit 解析 | [review.py](file://${projectPyPath}#L308-L328) 仅输出自由文本 |`,
        '| **2** | 监督真值未对齐 | 退回与热修未记入 TP/FP/FN |',
        '',
        '```python',
        'def score_round(tp: int, fp: int) -> float:',
        '    return tp / max(1, tp + fp)',
        '```',
      ].join('\n');

      const reviewPySource = [
        '# Synthetic review engine module',
        'def run_review(task_id: str) -> dict:',
        '    return {"task": task_id, "verdict": "PASSED"}',
      ].join('\n');

      // Build a long >6,000-char Markdown assistant reply with tables, code, file links, and tail marker
      const repeatedSections = Array.from({ length: 18 }, (_, i) =>
        `### 第 ${i + 1} 节：合成链路分析\n\n第 ${i + 1} 段验证长回复完整渲染不会被前端截断，包含 **加粗** 与 \`code_${i + 1}\` 片段。`,
      ).join('\n\n');
      const longReplyMarkdown = [
        `完整设计稿已写入沙箱：[pm-review-flywheel.md](file://${sandboxDocPath})，并审计了关联代码 [review.py](file://${projectPyPath}#L308-L328)。`,
        '',
        '| 维度 | 临时会话 | 项目会话 |',
        '| :--- | :--- | :--- |',
        '| 右侧预览 | GFM 渲染 + 源码切换 | DocTabView |',
        '',
        repeatedSections,
        '',
        'TAIL_SENTINEL_FULL_RENDER_OK',
      ].join('\n');

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/synthetic-ledger',
        lang: 'zh',
        server_now_ms: Date.now(),
        pms: [
          {
            name: 'pm-dudu',
            slug: 'dudu',
            project: 'dudu',
            repo: '/tmp/synthetic-repos/dudu',
            status: 'idle',
            kind: 'claude',
            model: 'opus',
          },
        ],
        tasks: [],
        quick_sessions: [
          makeQuick({
            id: 'q-parity-1',
            title: '我想对 pm 和 review 做一个数据飞轮',
            cwd: sandboxDir,
            scratch_files_count: 1,
            project_slug: 'dudu',
            project_name: 'dudu',
          }),
        ],
        events: [],
      });

      vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
        if (sub === 'session') {
          return {
            quick_id: args[0],
            scratch_files_count: 1,
            items: [
              {
                type: 'user',
                text: '请分析 **PM + Review** 飞轮并给出 `pm-review-flywheel.md` 方案',
                at: '2026-12-07 09:20:00',
              },
              {
                type: 'text',
                text: longReplyMarkdown,
                at: '2026-12-07 09:21:00',
              },
            ],
            prompts_pending: [],
          };
        }
        if (sub === 'files' && args.includes('--read')) {
          return {
            id: args[0],
            path: `${sandboxDir}/pm-review-flywheel.md`,
            size: sandboxDocMarkdown.length,
            binary: false,
            text: sandboxDocMarkdown,
          };
        }
        if (sub === 'files') {
          return {
            id: args[0],
            files: [{ path: 'pm-review-flywheel.md', size: sandboxDocMarkdown.length }],
          };
        }
        return {};
      });

      vi.spyOn(tauriBridge, 'readLocalFileBase64').mockImplementation(async (diskPath) => {
        if (diskPath === projectPyPath) {
          return {
            dataBase64: Buffer.from(reviewPySource, 'utf8').toString('base64'),
            mime: 'text/plain',
            bytes: reviewPySource.length,
          };
        }
        return {
          dataBase64: Buffer.from(sandboxDocMarkdown, 'utf8').toString('base64'),
          mime: 'text/markdown',
          bytes: sandboxDocMarkdown.length,
        };
      });

      await act(async () => {
        root = createRoot(container);
        root.render(<App />);
      });
      await flush();

      // Enter Quick Workspace
      await act(async () => {
        (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
      });
      await flush();

      const streamEl = container.querySelector('[data-testid="desktop-quick-stream"]') as HTMLElement;
      expect(streamEl).not.toBeNull();
      // Left conversation renders full long Markdown reply without truncation, including GFM table + tail sentinel + action footer
      expect(streamEl.textContent).toContain('TAIL_SENTINEL_FULL_RENDER_OK');
      expect(streamEl.querySelectorAll('table').length).toBeGreaterThanOrEqual(1);
      expect(streamEl.querySelectorAll('h3').length).toBe(18);
      expect(streamEl.querySelector('[data-testid^="copy-message-btn-"]')).not.toBeNull();
      expect(streamEl.querySelector('[data-testid^="quote-message-btn-"]')).not.toBeNull();
      expect(streamEl.querySelector('[data-testid^="copy-user-message-btn-"]')).not.toBeNull();

      // Click sandbox file:// link directly inside left conversation -> opens right workbench with rich HTML Markdown!
      const sandboxLink = Array.from(streamEl.querySelectorAll('a')).find((a) =>
        a.textContent?.includes('pm-review-flywheel.md'),
      ) as HTMLAnchorElement;
      expect(sandboxLink).toBeDefined();
      await act(async () => {
        sandboxLink.click();
      });
      await flush();

      const sidePanel = container.querySelector('[data-testid="split-workbench-aside"]') as HTMLElement;
      expect(sidePanel).not.toBeNull();
      expect(sidePanel.dataset.panelOpen).toBe('true');

      const previewEl = container.querySelector('[data-testid="doc-markdown-preview"]') as HTMLElement;
      expect(previewEl).not.toBeNull();
      // Rendered as HTML headings, GFM table, blockquote, code block — NOT raw Markdown <pre> dump!
      expect(previewEl.querySelector('h1')?.textContent).toContain('PM + Review 数据飞轮设计稿');
      expect(previewEl.querySelector('h2')?.textContent).toContain('0. 第一性原理诊断');
      expect(previewEl.querySelector('blockquote')?.textContent).toContain('零额外 PM 唤醒');
      expect(previewEl.querySelector('table thead th')?.textContent).toBe('#');
      expect(previewEl.querySelectorAll('table tbody tr').length).toBe(2);
      expect(previewEl.textContent).not.toContain('| :--- |');

      // Toolbar Copy button never wraps into two lines ("复\n制")
      const copyBtn = container.querySelector('[data-testid="doc-copy-btn"]') as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();
      expect(copyBtn.style.whiteSpace).toBe('nowrap');
      expect(copyBtn.style.flexShrink).toBe('0');

      // Toggle Preview -> Source -> Preview
      await act(async () => {
        (container.querySelector('[data-testid="doc-mode-source"]') as HTMLButtonElement).click();
      });
      const sourceEl = container.querySelector('[data-testid="doc-markdown-source"]') as HTMLElement;
      expect(sourceEl).not.toBeNull();
      expect(sourceEl.textContent).toContain('# PM + Review 数据飞轮设计稿');
      expect(sourceEl.textContent).toContain('| :--- |');

      await act(async () => {
        (container.querySelector('[data-testid="doc-mode-preview"]') as HTMLButtonElement).click();
      });
      expect(container.querySelector('[data-testid="doc-markdown-source"]')).toBeNull();
      const restoredPreviewEl = container.querySelector('[data-testid="doc-markdown-preview"]') as HTMLElement;
      expect(restoredPreviewEl.querySelector('h1')?.textContent).toContain('PM + Review 数据飞轮设计稿');

      // Click external project file:// link (review.py#L308-L328) from inside the right previewed Markdown -> opens review.py tab!
      const pyLink = Array.from(restoredPreviewEl.querySelectorAll('a')).find((a) =>
        a.textContent?.includes('review.py'),
      ) as HTMLAnchorElement;
      expect(pyLink).toBeDefined();
      await act(async () => {
        pyLink.click();
      });
      await flush();

      expect(container.querySelector('[data-testid^="workbench-tab-doc:local:"]')).not.toBeNull();
      const codeCard = container.querySelector('[data-testid="doc-code-viewer"]') as HTMLElement;
      expect(codeCard).not.toBeNull();
      expect(codeCard.textContent).toContain('python');
      expect(codeCard.textContent).toContain('def run_review');

      // Unified SplitWorkbench resize grip exists & responds to drag
      const grip = container.querySelector('[data-testid="split-workbench-resize-grip"]') as HTMLElement;
      expect(grip).not.toBeNull();
      await act(async () => {
        grip.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 800, bubbles: true }));
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('pointermove', { clientX: 720, bubbles: true }));
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('pointerup', { clientX: 720, bubbles: true }));
      });
      expect(storageMap.has('dudu.panelSizes')).toBe(true);
    } finally {
      if (origLocalStorage) {
        Object.defineProperty(window, 'localStorage', origLocalStorage);
      }
    }
  });

  it('supports clipboard paste, drag-and-drop, file pick, thumbnail preview/remove, lightbox zoom, and user bubble image rendering in Desktop QuickWorkspaceView', async () => {
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const session = makeQuick({
      id: 'q-img-desk',
      title: 'Desktop Image Quick Chat',
      cwd: '/tmp/synthetic-ledger/quick/q-img-desk/work',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      quick_sessions: [session],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        return {
          quick_id: args[0],
          items: [
            {
              type: 'user',
              text: '帮我看下这张报错图\n\n[Attachments]\n- /tmp/synthetic-ledger/quick/q-img-desk/attachments/existing.png',
              at: '2026-12-07 10:00:00',
            },
            {
              type: 'text',
              text: '看到了，这是一个样式对齐问题。',
              at: '2026-12-07 10:00:05',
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
      bytes: file.size || 256,
      isImage: true,
    }));
    vi.spyOn(tauriBridge, 'stageAttachment').mockImplementation(async (srcPath) => ({
      path: srcPath,
      name: srcPath.split('/').pop() || 'file.png',
      bytes: 512,
      isImage: true,
    }));
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"ok":true}', stderr: '' });

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await flush();

    // Open Quick Workspace
    await act(async () => {
      (container.querySelector('[data-testid="sidebar-quick-agents-row"]') as HTMLElement).click();
    });
    await flush();

    // 1. Existing user bubble splits [Attachments] into clickable image thumbnail -> opens ImageLightboxModal
    const existingThumbBtn = container.querySelector(
      '[data-testid="quick-user-image-existing.png"]',
    ) as HTMLButtonElement;
    expect(existingThumbBtn).not.toBeNull();
    expect(existingThumbBtn.querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,');

    await act(async () => {
      existingThumbBtn.click();
    });
    await flush();
    const lightbox = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(lightbox).not.toBeNull();
    // Close lightbox via Esc
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();

    // 2. Paste image (⌘V) into reply composer -> shows thumbnail chip + lightbox preview
    const replyInput = container.querySelector(
      '[data-testid="desktop-quick-reply-input"]',
    ) as HTMLTextAreaElement;
    expect(replyInput).not.toBeNull();
    expect(replyInput.placeholder).toBe('继续追问…');
    expect(replyInput.placeholder).not.toContain('Enter');

    const replyAttachBtn = container.querySelector(
      '[data-testid="desktop-quick-reply-attach-btn"]',
    ) as HTMLButtonElement;
    expect(replyAttachBtn).not.toBeNull();
    expect(replyAttachBtn.style.backgroundColor).toBe('transparent');

    const pastedFile = new File(['png-bytes'], 'pasted-shot.png', { type: 'image/png' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: {
        files: [pastedFile],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedFile }],
        getData: () => '',
      },
    });
    await act(async () => {
      replyInput.dispatchEvent(pasteEv);
    });
    await flush();

    expect(container.querySelector('[data-testid="quick-staged-attachment-pasted-shot.png"]')).not.toBeNull();
    const stagedThumb = container.querySelector(
      '[data-testid="quick-staged-thumb-pasted-shot.png"]',
    ) as HTMLButtonElement;
    expect(stagedThumb).not.toBeNull();

    // 3. Drag-and-drop second image into reply composer -> merges without duplicates
    const dropFile = new File(['png-2'], 'dropped-ui.png', { type: 'image/png' });
    const dropEv = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
    Object.defineProperty(dropEv, 'dataTransfer', {
      value: {
        files: [dropFile],
        getData: () => '',
      },
    });
    const composerBox = container.querySelector('[data-testid="desktop-quick-reply-composer"]') as HTMLElement;
    await act(async () => {
      composerBox.dispatchEvent(dropEv);
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-staged-attachment-dropped-ui.png"]')).not.toBeNull();

    // 4. One-click remove the pasted image, keep only the dropped image
    await act(async () => {
      (container.querySelector('[data-testid="quick-staged-remove-pasted-shot.png"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="quick-staged-attachment-pasted-shot.png"]')).toBeNull();
    expect(container.querySelector('[data-testid="quick-staged-attachment-dropped-ui.png"]')).not.toBeNull();

    // 5. Attachment-only send -> invokes pmExec with --attachment & placeholder --text, renders optimistic image thumb
    const sendBtn = container.querySelector('[data-testid="desktop-quick-reply-send"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });
    await flush();

    const sendCall = pmExecSpy.mock.calls.find(
      (c) => Array.isArray(c[0]) && c[0][0] === 'quick' && c[0][1] === 'send',
    );
    expect(sendCall).toBeDefined();
    expect(sendCall?.[0]).toContain('--attachment');
    expect(sendCall?.[0]).toContain('/tmp/synthetic-ledger/tmp/attachments/dropped-ui.png');
    expect(sendCall?.[0]).toContain('--text=请查看附件');
    expect(container.querySelector('[data-testid="quick-user-image-dropped-ui.png"]')).not.toBeNull();
  });

  it('supports image paste/upload, thumbnail removal, sending --attachment, and user bubble image rendering in SideChatTabView', async () => {
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const sideSession = makeQuick({
      id: 'q-side-img',
      title: 'Side Chat Image Session',
      project_slug: 'alpha',
      project_name: 'Alpha',
      cwd: '/tmp/synthetic-ledger/quick/q-side-img/work',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [
        {
          name: 'pm-alpha',
          slug: 'alpha',
          project: 'Alpha',
          repo: '/tmp/synthetic-repos/alpha',
          status: 'idle',
          kind: 'claude',
          model: 'opus',
        },
      ],
      tasks: [],
      quick_sessions: [sideSession],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-side-img',
      items: [
        {
          type: 'user',
          text: '侧栏图\n\n[Attachments]\n- /tmp/synthetic-ledger/quick/q-side-img/attachments/side-old.png',
          at: '2026-12-07 10:10:00',
        },
      ],
      prompts_pending: [],
    });
    vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      dataBase64: tinyPngB64,
      mime: 'image/png',
      bytes: 68,
    });
    vi.spyOn(tauriBridge, 'uploadBrowserFile').mockImplementation(async (file) => ({
      path: `/tmp/synthetic-ledger/tmp/attachments/${file.name}`,
      name: file.name,
      bytes: file.size || 128,
      isImage: true,
    }));
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"ok":true}', stderr: '' });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <SideChatTabView
            tab={{
              id: 'side-chat-1',
              key: 'side-chat-1',
              kind: 'side-chat',
              title: 'Side Chat',
              pinned: false,
              lastActiveAt: Date.now(),
              payload: { quickId: 'q-side-img', projectSlug: 'alpha' },
            }}
          />
          <ImageLightboxModal />
        </AppProvider>,
      );
    });
    await flush();

    // Existing image renders in side-chat user bubble and opens lightbox on click
    const oldThumb = container.querySelector(
      '[data-testid="quick-user-image-side-old.png"]',
    ) as HTMLButtonElement;
    expect(oldThumb).not.toBeNull();
    await act(async () => {
      oldThumb.click();
    });
    await flush();
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();

    // Upload via hidden file input in SideChatTabView
    const fileInput = container.querySelector('[data-testid="side-chat-file-input"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const imgFile = new File(['side-img'], 'side-new.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [imgFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-testid="quick-staged-attachment-side-new.png"]')).not.toBeNull();

    // Send attachment-only message in SideChatTabView
    const sendBtn = container.querySelector('[data-testid="side-chat-send-btn"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalled();
    const argv = pmExecSpy.mock.calls[0]?.[0] as string[];
    expect(argv).toContain('--attachment');
    expect(argv).toContain('/tmp/synthetic-ledger/tmp/attachments/side-new.png');
    expect(argv).toContain('--text=请查看附件');
  });
});
