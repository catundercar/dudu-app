// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import tauriBridge from '../bridge/tauri';
import type { PmStatePayload } from '../bridge/types';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const state: PmStatePayload = {
  home: '/tmp/menu-ledger',
  lang: 'en',
  pms: [
    { name: 'pm-alpha', project: 'alpha', slug: 'alpha', repo: '/tmp/alpha', archived_count: 0 },
    { name: 'pm-beta', project: 'beta', slug: 'beta', repo: '/tmp/beta' },
  ],
  tasks: [
    {
      pm: 'pm-alpha',
      id: 'feature',
      title: 'Menu integration',
      number: 490,
      status: 'in_progress',
      branch: 'feat/menu',
    },
    { pm: 'pm-alpha', id: 'old', title: 'Delivered', number: 489, status: 'done', branch: 'feat/delivered' },
  ],
  events: [{ pm: 'pm-alpha', type: 'pm', at: '2026-11-28 09:01:00', text: 'A **selected** paragraph.' }],
  quick_sessions: ['one', 'two'].map((id) => ({
    id,
    title: 'Quick ' + id,
    cwd: '/tmp/' + id,
    status: 'idle',
    title_source: 'user',
    profile: '',
    kind: 'codex',
    model: '',
    effort: '',
    terminal: '',
    pane: '',
    turn_count: 0,
    scratch_files_count: 0,
    created_at: '',
    updated_at: '',
    last_active_ms: 0,
  })),
};

describe('desktop menu actions through the workspace', () => {
  let host: HTMLDivElement;
  let root: Root;
  const writeText = vi.fn().mockResolvedValue(undefined);
  beforeEach(async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        ...state,
        pms: [{ name: 'pm-beta', slug: 'beta', repo: '/srv/beta', archived_count: 0 }],
        tasks: [
          {
            pm: 'pm-beta',
            id: 'old',
            number: 17,
            title: 'Remote delivery',
            status: 'done',
            worktree: '/srv/wt',
          },
        ],
        events: [],
        quick_sessions: [],
      },
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { ready: ['codex'], detected: ['codex'], installed: ['codex'], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') return { events: state.events, earlier: false };
      if (sub === 'library')
        return { files: [{ root: 'docs', path: 'plan.md', title: 'Project plan', writable: true }] };
      if (sub === 'memory')
        return { files: [{ root: 'memory', name: 'A decision', path: 'decision.md', writable: true }] };
      if (sub === 'file') return { text: '# Document', version: 'v1', size: 10 };
      if (sub === 'session') return { items: [{ type: 'text', text: 'Worker **markdown**.' }] };
      return {};
    });
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });
    Element.prototype.scrollIntoView ??= () => {};
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => root.render(<App />));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    writeText.mockClear();
  });

  function el(selector: string) {
    const node = host.querySelector<HTMLElement>(selector);
    expect(node, selector).toBeTruthy();
    return node!;
  }
  function byText(selector: string, label: string, parent: ParentNode = host) {
    const node = Array.from(parent.querySelectorAll<HTMLElement>(selector)).find(
      (n) => n.textContent?.trim() === label,
    );
    expect(node, label).toBeTruthy();
    return node!;
  }
  async function click(node: HTMLElement) {
    await act(async () => node.click());
  }
  async function menu(node: HTMLElement) {
    await act(async () => {
      node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
  }
  async function choose(label: string) {
    await click(byText('[role="menuitem"]', label, document.body));
  }
  const project = (name: string) => el('[data-testid="sidebar-rename-btn-pm-' + name + '"]').parentElement!;
  async function index(name: string) {
    const show = host.querySelector<HTMLButtonElement>('button[aria-label="Show side panel"]');
    if (show) await click(show);
    const direct = Array.from(host.querySelectorAll<HTMLElement>('button[role="tab"]')).find(
      (n) => n.textContent?.trim() === name,
    );
    if (direct) {
      await click(direct);
      return;
    }
    // Library / Memory are hidden by default and reachable from the `+` launcher
    await click(el('[data-testid="split-new-tab-btn"]'));
    await click(
      el(
        name === 'Library'
          ? '[data-testid="launcher-secondary-library"]'
          : '[data-testid="launcher-secondary-memory"]',
      ),
    );
  }

  it('opens folders and Advisor for the clicked project, then navigates from its board to the diff', async () => {
    await menu(project('beta'));
    await choose('Manage workspace folders');
    expect(document.querySelector('[data-testid="workspace-folders-popover"]')).toBeTruthy();
    await menu(project('alpha'));
    await choose('Configure Advisor');
    expect(el('[data-testid="desktop-advisor-config"]')).toBeTruthy();
    await menu(project('alpha'));
    await choose('Open project board');
    await menu(el('[data-testid="board-task-row-feature"]'));
    await choose('View diff');
    expect(el('[data-testid="thread-subtab-changes"]').getAttribute('aria-selected')).toBe('true');
  });

  it('copies the thread number and branch and archives only finished tasks', async () => {
    await index('Threads');
    const row = el('[data-testid="thread-row-feature"]');
    await menu(row);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('Archive task');
    await choose('Copy number');
    expect(writeText).toHaveBeenLastCalledWith('#490');
    await menu(row);
    await choose('Copy branch name');
    expect(writeText).toHaveBeenLastCalledWith('feat/menu');
    await menu(el('[data-testid="thread-row-old"]'));
    await choose('Archive task');
    expect(tauriBridge.pmExec).toHaveBeenCalledWith(['task', 'archive', '--', 'old'], null, '/tmp/alpha');
  });

  it('queues selected text with a remark and copies the original Markdown in a thread', async () => {
    const message = el('[data-event-key][data-quote-author="PM"]');
    const range = document.createRange();
    range.selectNodeContents(message.querySelector('strong')!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await menu(message);
    expect(document.querySelector('[role="menuitem"]')?.textContent?.trim()).toBe('Copy selected text');
    await choose('Quote and comment');
    expect(el('[data-testid="inline-remark-preview"]').textContent).toContain('selected');
    const input = el('[data-testid="inline-remark-input"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Check this');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(el('[data-testid="inline-remark-confirm"]'));
    expect(el('[data-testid="quote-chip-with-reply"]').textContent).toBe('With reply');
    await index('Threads');
    await menu(el('[data-testid="thread-row-feature"]'));
    await choose('Open details');
    await menu(el('[data-item-key][data-event-key][data-quote-author]:not([data-quote-author="PM"])'));
    await choose('Copy message Markdown');
    expect(writeText).toHaveBeenLastCalledWith('Worker **markdown**.');
  });

  it('reveals a local library file, copies the tab path, and closes the target tab', async () => {
    const reveal = vi.spyOn(tauriBridge, 'revealInFinder').mockResolvedValue();
    await index('Library');
    const row = byText('span', 'plan.md').closest<HTMLElement>('.transition-craft')!;
    await menu(row);
    await choose('Show in Finder');
    expect(reveal).toHaveBeenCalledWith('/tmp/menu-ledger/projects/alpha/docs/plan.md');
    await menu(row);
    await choose('Open preview');
    const tab = el('div[role="tab"][aria-selected="true"]');
    await menu(tab);
    await choose('Copy file path');
    expect(writeText).toHaveBeenLastCalledWith('/tmp/menu-ledger/projects/alpha/docs/plan.md');
    await menu(tab);
    await choose('Close tab');
    expect(tab.isConnected).toBe(false);
  });

  it('opens the recoverable delete confirmation for a memory before running the versioned command', async () => {
    await index('Memory');
    const row = byText('span,div', 'A decision').closest<HTMLElement>('.transition-craft')!;
    await menu(row);
    await choose('Delete document');
    expect(vi.mocked(tauriBridge.pmExec).mock.calls.some(([args]) => args.includes('delete'))).toBe(false);
    await click(byText('button', 'Delete'));
    expect(tauriBridge.pmExec).toHaveBeenCalledWith(
      ['project', 'delete', '--root', 'memory', '--if-version=v1', '--', 'alpha', 'decision.md'],
      '',
      '/tmp/alpha',
    );
  });

  it('uses the remote task ID and machine, and keeps remote documents out of the local file manager', async () => {
    await click(el('[data-testid="sidebar-rename-btn-dev/pm-beta"]').parentElement!);
    await index('Threads');
    await menu(el('[data-testid="thread-row-dev/old"]'));
    await choose('Retire task workspace');
    expect(tauriBridge.pmExec).toHaveBeenCalledWith(['retire', '--', 'old'], 'dev', '/srv/beta');
    await index('Library');
    await menu(byText('span', 'plan.md').closest<HTMLElement>('.transition-craft')!);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/Finder|Explorer/);
    await choose('Copy relative path');
    expect(writeText).toHaveBeenLastCalledWith('plan.md');
  });

  it('targets the right Quick Agent from the overview for rename, archive and delete confirmation', async () => {
    await click(el('[data-testid="sidebar-quick-new-btn"]'));
    await menu(el('[data-testid="desktop-quick-list-row-two"]'));
    await choose('Archive session');
    expect(tauriBridge.pmExec).toHaveBeenCalledWith(['quick', 'archive', 'two', '--json'], null);
    await menu(el('[data-testid="desktop-quick-list-row-two"]'));
    await choose('Rename');
    expect((el('header input') as HTMLInputElement).value).toBe('Quick two');
    await menu(el('[data-testid="desktop-quick-tab-one"]'));
    await choose('Delete permanently');
    expect(byText('button', 'Delete permanently').parentElement?.parentElement?.textContent).toContain(
      'Quick one',
    );
    expect(vi.mocked(tauriBridge.pmExec).mock.calls.some(([args]) => args.includes('delete'))).toBe(false);
    await click(byText('button', 'Delete permanently'));
    expect(tauriBridge.pmExec).toHaveBeenCalledWith(['quick', 'delete', 'one', '--json'], null);
  });
});
