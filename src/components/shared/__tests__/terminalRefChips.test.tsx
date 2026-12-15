// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HcTerminal, PmRecord, QuickSessionRecord, TaskRecord } from '../../../bridge/types';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const appMock = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../state/AppContext', () => ({ useApp: () => appMock.current }));

import { MarkdownContent } from '../MarkdownContent';

function term(address: string, extra: Partial<HcTerminal> = {}): HcTerminal {
  return { address, labels: {}, argv: ['claude'], cwd: '/tmp/demo', state: 'live', created_ms: 1, ...extra };
}

const LONG_TITLE = 'Render bare terminal ids as readable thread chips in every PM conversation view';

function createPm(extra: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-demo',
    slug: 'demo',
    project: 'demo',
    repo: '/tmp/demo',
    status: 'working',
    pane: 'hc:t2tr',
    helpers: [
      { name: 'researcher', terminal: 'hc:t70', status: 'running', started: '2026-12-12 09:00:00' },
    ],
    ...extra,
  };
}

function createTasks(): TaskRecord[] {
  return [
    { id: 'thread-links', number: 882, pm: 'pm-demo', title: LONG_TITLE, status: 'in_progress', pane: 'hc:t3b6' },
    { id: 'other-proj', number: 41, pm: 'pm-other', title: 'Other project task', status: 'in_progress', pane: 'hc:t8' },
  ];
}

function setupApp(overrides: Record<string, unknown> = {}) {
  const pm = createPm();
  const quick = {
    id: 'q-1',
    title: 'Release notes draft',
    title_source: 'user',
    status: 'idle',
    profile: 'default',
    kind: 'claude',
    model: '',
    pane: 'hc:q7',
  } as unknown as QuickSessionRecord;
  const spies = {
    openThreadInPanel: vi.fn(),
    openHelperInPanel: vi.fn(),
    selectProject: vi.fn(),
    selectQuickSession: vi.fn(),
  };
  appMock.current = {
    lang: 'en',
    theme: 'graphite',
    activePage: 'project',
    activePm: pm,
    bootstrap: null,
    mergedState: {
      home: '/tmp/ledger',
      pms: [pm, { name: 'pm-other', slug: 'other', project: 'other', repo: '/tmp/other', status: 'idle' }],
      tasks: createTasks(),
      quick_sessions: [quick],
    },
    terminals: [
      term('t2tr'),
      term('t3b6'),
      term('t70', { labels: { helper: 'researcher', 'helper.of': 'pm-demo' }, parent: 't2tr' }),
      term('t60', { name: 'build watcher' }),
      term('q7'),
    ],
    openDocInPanel: vi.fn(),
    setLightboxImage: vi.fn(),
    ...spies,
    ...overrides,
  };
  return { pm, spies };
}

describe('MarkdownContent terminal id chips', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container.remove();
    localStorage.clear();
    vi.clearAllMocks();
  });

  async function render(markdown: string, pm: PmRecord | null, lang: 'en' | 'zh' = 'en') {
    await act(async () => {
      root = createRoot(container);
      root.render(<MarkdownContent markdown={markdown} pm={pm} lang={lang} />);
    });
  }

  const chip = (raw: string) => container.querySelector<HTMLElement>(`[data-terminal-ref="${raw}"]`);

  it('renders a task terminal in plain text as "#num title", truncatable, full title in tooltip, opening the thread', async () => {
    const { pm, spies } = setupApp();
    await render('Worker hc:t3b6 is on it.', pm);

    const btn = chip('hc:t3b6')!;
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.classList.contains('md-terminal-ref')).toBe(true);
    expect(btn.dataset.terminalKind).toBe('task');
    expect(btn.querySelector('.md-terminal-ref-label')?.textContent).toBe(`#882 ${LONG_TITLE}`);
    expect(btn.title).toBe(`#882 ${LONG_TITLE} · hc:t3b6`);
    expect(container.textContent).toBe(`Worker #882 ${LONG_TITLE} is on it.`);

    await act(async () => btn.click());
    expect(spies.openThreadInPanel).toHaveBeenCalledWith('thread-links', { title: LONG_TITLE });
  });

  it('renders a backticked terminal id as a chip, but leaves code spans with other text alone', async () => {
    const { pm, spies } = setupApp();
    await render('See `hc:t3b6` and run `hc:t3b6 restart`.', pm);

    const btn = chip('hc:t3b6')!;
    expect(btn.dataset.terminalKind).toBe('task');
    expect(btn.closest('code')).toBeNull();
    const codes = [...container.querySelectorAll('code')].map((c) => c.textContent);
    expect(codes).toEqual(['hc:t3b6 restart']);

    await act(async () => btn.click());
    expect(spies.openThreadInPanel).toHaveBeenCalledWith('thread-links', { title: LONG_TITLE });
  });

  it('never rewrites ids inside fenced multi-line code blocks', async () => {
    const { pm } = setupApp();
    await render(['```sh', 'hc send hc:t3b6 "hi"', 'echo `hc:t3b6`', '```'].join('\n'), pm);

    expect(container.querySelector('[data-terminal-ref]')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('hc send hc:t3b6 "hi"');
    expect(container.querySelector('pre')?.textContent).toContain('echo `hc:t3b6`');
  });

  it('opens helper, PM and quick session terminals, and shows named terminals by name', async () => {
    const { pm, spies } = setupApp();
    await render('Helper hc:t70, PM hc:t2tr, quick hc:q7, watcher hc:t60.', pm);

    const helperChip = chip('hc:t70')!;
    expect(helperChip.dataset.terminalKind).toBe('helper');
    expect(helperChip.textContent).toContain('researcher');
    await act(async () => helperChip.click());
    expect(spies.openHelperInPanel).toHaveBeenCalledTimes(1);
    const [helperKey, helperOpts] = spies.openHelperInPanel.mock.calls[0];
    expect(String(helperKey)).toContain('t70');
    expect(helperOpts).toMatchObject({ title: 'researcher', pinned: true });

    const pmChip = chip('hc:t2tr')!;
    expect(pmChip.textContent).toBe('demo · PM');
    await act(async () => pmChip.click());
    expect(spies.selectProject).toHaveBeenCalledWith('pm-demo');

    const quickChip = chip('hc:q7')!;
    expect(quickChip.textContent).toBe('Release notes draft');
    await act(async () => quickChip.click());
    expect(spies.selectQuickSession).toHaveBeenCalledWith('q-1');

    const watcher = chip('hc:t60')!;
    expect(watcher.tagName).toBe('SPAN');
    expect(watcher.textContent).toBe('build watcher');
    expect(watcher.title).toBe('Terminal build watcher · hc:t60');
    expect(container.textContent).not.toContain('hc:t60');
  });

  it('keeps unknown terminal ids as plain text', async () => {
    const { pm } = setupApp();
    await render('Unknown hc:tzzz and `hc:tqqq` stay as written.', pm);

    expect(container.querySelector('[data-terminal-ref]')).toBeNull();
    expect(container.textContent).toBe('Unknown hc:tzzz and hc:tqqq stay as written.');
    expect(container.querySelector('code')?.textContent).toBe('hc:tqqq');
  });

  it('jumps to the owning project when the terminal belongs to another project task', async () => {
    const { pm, spies } = setupApp();
    await render('Cross-project hc:t8.', pm);

    const btn = chip('hc:t8')!;
    expect(btn.textContent).toBe('#41 Other project task');
    await act(async () => btn.click());
    expect(spies.selectProject).toHaveBeenCalledWith('pm-other', { threadId: 'other-proj' });
    expect(spies.openThreadInPanel).not.toHaveBeenCalled();
  });

  it('resolves bare ids against the remote machine of a remote project', async () => {
    const remotePm = createPm({ name: 'studio/pm-demo', machine: 'studio', helpers: [] });
    const spies = {
      openThreadInPanel: vi.fn(),
      selectProject: vi.fn(),
    };
    setupApp({
      activePm: remotePm,
      mergedState: {
        home: '/tmp/ledger',
        pms: [remotePm],
        tasks: [
          { id: 'local-t5', number: 5, pm: 'pm-local', title: 'Local task', status: 'in_progress', pane: 'hc:t5' },
          {
            id: 'studio/remote-t5',
            number: 6,
            pm: 'studio/pm-demo',
            title: 'Remote task',
            status: 'in_progress',
            pane: 'hc:t5',
            machine: 'studio',
          },
        ],
        quick_sessions: [],
      },
      terminals: [term('studio/t5')],
      ...spies,
    });
    await render('Remote worker hc:t5.', remotePm);

    const btn = chip('hc:t5')!;
    expect(btn.textContent).toBe('#6 Remote task');
    await act(async () => btn.click());
    expect(spies.openThreadInPanel).toHaveBeenCalledWith('studio/remote-t5', { title: 'Remote task' });
  });

  it('uses Chinese copy for terminal tooltips in zh', async () => {
    const { pm } = setupApp({ lang: 'zh' });
    await render('观察 hc:t60。', pm, 'zh');
    expect(chip('hc:t60')!.title).toBe('终端 build watcher · hc:t60');
    expect(container.textContent).toBe('观察 build watcher。');
  });

  it('does not decorate terminal ids outside chat (pm=null docs/quick contexts keep raw text)', async () => {
    setupApp();
    await render('Doc mentions hc:t3b6.', null);
    expect(container.querySelector('[data-terminal-ref]')).toBeNull();
    expect(container.textContent).toBe('Doc mentions hc:t3b6.');
  });
});
