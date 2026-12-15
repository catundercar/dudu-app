import { MobileConversationView } from '../../mobile/MobileConversationView';
import { ConversationStream } from '../ConversationStream';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, LedgerEvent, PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import { clearDraft, draftKey, timeline, readDrafts, saveDraft } from '../../../domain';
import { AppProvider, useApp } from '../../../state/AppContext';
import {
  clearLocalImageCache,
  clearRepoFilesCache,
  Composer,
  MarkdownContent,
  normalizeHcKeySequence,
  ProjectConversationView,
  resolvePmSlug,
} from '../index';

// Enable React 19 act environment flag for clean synchronous DOM updates
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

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
    context_tokens: 175_000,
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
      answered: false,
      options: ['Use Ed25519 keys', 'Keep HMAC-SHA256'],
      option_notes: ['Asymmetric verification across edge workers', 'Simpler local secret setup'],
      recommended: true,
    },
    {
      id: 'ui-polish',
      number: 15,
      pm: 'pm-orbit',
      title: 'Conversation stream polish',
      status: 'in_progress',
      latest: 'status=in_progress; Implementing turn folding',
    },
  ];
}

function createMockEvents(): LedgerEvent[] {
  return [
    {
      at: '2026-11-28 09:00:00',
      type: 'user',
      text: 'Please start #15 and check auth options.',
      msg_id: 'u-init-1',
    },
    {
      at: '2026-11-28 09:01:00',
      type: 'pm',
      by: 'hc:t4',
      text: 'Dispatched [Conversation stream polish](thread:ui-polish) and reviewed [Design Spec](library:docs/spec.md).\n\n```ts\nconst ready = true;\n```',
    },
    {
      at: '2026-11-28 09:01:10',
      type: 'thread',
      task: 'ui-polish',
      status: 'in_progress',
      title: 'Conversation stream polish',
      text: 'status=in_progress; Implementing turn folding',
    },
    {
      at: '2026-11-28 09:02:00',
      type: 'thread',
      task: 'auth-flow',
      status: 'blocked',
      title: 'Auth token rotation',
      text: 'status=blocked; Which signing scheme should we use for session tokens?',
      options: ['Use Ed25519 keys', 'Keep HMAC-SHA256'],
      option_notes: ['Asymmetric verification across edge workers', 'Simpler local secret setup'],
      recommended: true,
      recommended_index: 0,
    },
  ];
}

describe('Conversation Engine Helpers & Components', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
        localStorage.clear();
      }
    } catch {
      /* Node 22+ without --localstorage-file uses composer's fallbackStorage */
    }
    clearDraft('pm:pm-orbit');
    clearLocalImageCache();
    clearRepoFilesCache();
    vi.restoreAllMocks();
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

  it.each(['desktop', 'mobile'])('only shows the empty greeting after the first successful %s read', async platform => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/work', lang: 'en', pms: [{ name: 'pm-project-a', slug: 'project-a', repo: '/work/project-a' }], tasks: [], events: [],
    });
    let finish!: (page: { events: LedgerEvent[] }) => void;
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    root = createRoot(container);
    await act(async () => root!.render(
      <AppProvider>
        {platform === 'mobile' ? <MobileConversationView onBackToProjects={() => {}} /> : <ProjectConversationView />}
      </AppProvider>,
    ));
    const loading = () => container.querySelector('[data-testid="conversation-loading"]');
    const empty = 'Nothing said in this project yet.';
    expect(loading()?.getAttribute('role')).toBe('status');
    expect(container.textContent).not.toContain(empty);
    await act(async () => finish({ events: [] }));
    expect(loading()).toBeNull();
    expect(container.textContent).toContain(empty);
  });

  it.each(['desktop', 'mobile'])('keeps older history reachable without declaring the %s project empty', async platform => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/work', lang: 'en', pms: [{ name: 'pm-project-a', slug: 'project-a', repo: '/work/project-a' }], tasks: [], events: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [{ type: 'event', source: 'external:scheduler', text: 'tick' }], from: 10, offset: 20, earlier: true,
    });
    root = createRoot(container);
    await act(async () => root!.render(
      <AppProvider>
        {platform === 'mobile' ? <MobileConversationView onBackToProjects={() => {}} /> : <ProjectConversationView />}
      </AppProvider>,
    ));
    expect(container.querySelector('[data-testid$="load-earlier-btn"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Nothing said in this project yet.');
  });

  it.each([true, false])('preserves the mobile reader position when a 65-row table mounts (following=%s)', async following => {
    const intersections = new Map<Element, () => void>();
    const resizes = new Map<Element, () => void>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private notify: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe(el: Element) { intersections.set(el, () => this.notify([{ isIntersecting: true }])); }
      disconnect() {}
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: () => void) {}
      observe(el: Element) { resizes.set(el, this.notify); }
      disconnect() {}
    });
    try {
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/work', pms: [{ name: 'pm-project-a', slug: 'project-a', repo: '/work/project-a' }], tasks: [], events: [],
      });
      let finish!: (page: { events: LedgerEvent[] }) => void;
      vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      root = createRoot(container);
      await act(async () => root!.render(<AppProvider><MobileConversationView onBackToProjects={() => {}} /></AppProvider>));
      const stream = container.querySelector<HTMLElement>('[data-testid="mobile-conversation-scroll"]')!;
      let top = 0;
      Object.defineProperties(stream, {
        clientHeight: { value: 600 },
        scrollHeight: { get: () => stream.querySelector('table') ? 1754 : 1200 },
        scrollTop: {
          get: () => top,
          set: (v: number) => { top = Math.max(0, Math.min(v, stream.scrollHeight - stream.clientHeight)); },
        },
      });
      const rows = Array.from({ length: 65 }, (_, i) => `| Row ${i} | ${i} |`);
      const text = ['| Row | Value |', '| --- | --- |', ...rows].join('\n');
      await act(async () => finish({ events: [{ type: 'pm', text }] }));
      expect(top).toBe(600);
      stream.dispatchEvent(new Event('scroll'));
      if (!following) {
        stream.scrollTop = 200;
        stream.dispatchEvent(new Event('scroll'));
      }
      await act(async () => { for (const notify of intersections.values()) notify(); });
      expect(stream.querySelectorAll('table tbody tr')).toHaveLength(65);
      // Only descendants change size. The keyboard and the viewport are stationary.
      for (const [el, notify] of resizes) {
        if (el !== stream && stream.contains(el)) notify();
      }
      expect(top).toBe(following ? 1154 : 200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders cached chat on remount before the incremental read resolves', async () => {
    const pm = createMockPm({ waiting: 0 });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/chat', pms: [pm], tasks: [], events: [] });
    let finishDelta!: (page: unknown) => void;
    const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (_sub, args = []) => {
      if (args.includes('--after')) return new Promise(resolve => { finishDelta = resolve; });
      return { events: [{ type: 'user', text: 'cached message' }], from: 0, offset: 210 };
    });

    root = createRoot(container);
    const render = (show: boolean) => act(async () => {
      root!.render(<AppProvider>{show && <ProjectConversationView />}</AppProvider>);
    });
    await render(true);
    expect(query.mock.calls).toEqual([['events', ['orbit', '--limit', '60'], null]]);
    await render(false);
    await render(true);
    expect(query.mock.calls[1]).toEqual(['events', ['orbit', '--after', '210', '--limit', '60'], null]);
    expect(container.textContent).toContain('cached message');
    await act(async () => {
      finishDelta({ events: [{ type: 'user', text: 'new message' }], from: 210, offset: 310 });
    });
    expect(container.textContent).toContain('cached message');
    expect(container.textContent).toContain('new message');
  });

  it('starts a fresh tail on a different gateway with the same project slug and ignores late replies', async () => {
    let epoch = 1;
    let hostChange!: Parameters<typeof tauriBridge.onActiveHostChange>[0];
    let connection!: Parameters<typeof tauriBridge.onConnectionStatusChange>[0];
    vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => epoch);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => String(epoch));
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation(fn => { hostChange = fn; return () => {}; });
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation(fn => { connection = fn; return () => {}; });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/chat', pms: [createMockPm({ waiting: 0 })], tasks: [], events: [],
    });
    let finishOld!: (value: unknown) => void;
    let finishNew!: (value: unknown) => void;
    const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
      .mockResolvedValueOnce({ events: [{ type: 'pm', text: 'old host' }], offset: 88 })
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    root = createRoot(container);
    const render = (visible: boolean) => act(async () => {
      root!.render(<AppProvider>{visible && <ProjectConversationView />}</AppProvider>);
    });
    await render(true);
    await render(false);
    await render(true);
    expect(container.textContent).toContain('old host');
    await act(async () => {
      hostChange('2', ++epoch);
      connection('connected');
    });
    expect(query.mock.calls[2]).toEqual(['events', ['orbit', '--limit', '60'], null]);
    expect(container.textContent).not.toContain('old host');
    await act(async () => finishNew({ events: [{ type: 'pm', text: 'new host' }], offset: 21 }));
    await act(async () => finishOld({ events: [{ type: 'pm', text: 'late reply' }], from: 88, offset: 99 }));
    expect(container.textContent).toContain('new host');
    expect(container.textContent).not.toContain('late reply');
  });

  it('follows new messages and thinking at the bottom, and counts unread only after scrolling up', async () => {
    const pm = createMockPm();
    const events: LedgerEvent[] = [{ type: 'user', at: '2026-11-28 09:00:00', text: 'First' }];
    const props = {
      pm, tasks: [], terminals: [], hasEarlier: false, loadingEarlier: false, earlierLoadedCount: 0,
      onLoadEarlier: vi.fn(), onToggleReplyFold: vi.fn(), onAddQuote: vi.fn(),
      onAnswerQuestion: vi.fn(), onRetryPending: vi.fn(),
    };
    root = createRoot(container);
    const render = (working: boolean) => act(async () => {
      root!.render(<AppProvider><ConversationStream {...props} isPmWorking={working}
        blocks={timeline(events, [], pm)} /></AppProvider>);
    });
    await render(false);
    const el = container.querySelector<HTMLElement>('[data-testid="conversation-scroll"]')!;
    let height = 900;
    let top = 500;
    Object.defineProperties(el, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, height - 400); } },
    });
    const scroll = () => act(async () => { el.dispatchEvent(new Event('scroll')); });
    const jump = () => container.querySelector('[data-testid="jump-to-bottom-btn"]');
    await scroll();
    height += 240;
    await scroll(); // Layout changed the distance, but the reader never moved up.
    await render(true);
    expect(top).toBe(height - 400);
    expect(jump()).toBeNull();

    events.push({ type: 'pm', at: '2026-11-28 09:01:00', text: 'Reply' });
    height += 300;
    await render(false);
    expect(top).toBe(height - 400);
    expect(jump()).toBeNull();

    top -= 320;
    await scroll();
    events.push({ type: 'user', at: '2026-11-28 09:02:00', text: 'Another message' });
    events.push({ type: 'pm', at: '2026-11-28 09:03:00', text: 'Second message in the batch' });
    await render(false);
    expect(jump()?.textContent).toContain('(2)');
    events.unshift({ type: 'pm', at: '2026-11-28 08:00:00', text: 'Older history' });
    await render(true);
    expect(jump()?.textContent).toContain('(2)');
    top = height - 400 - 64;
    await scroll();
    expect(top).toBe(height - 400);
    expect(jump()).toBeNull();
  });

  it('normalizes raw terminal key sequences into hc keys named arguments', () => {
    expect(normalizeHcKeySequence('\r')).toEqual(['enter']);
    expect(normalizeHcKeySequence('\u001b')).toEqual(['esc']);
    expect(normalizeHcKeySequence('1\r')).toEqual(['1', 'enter']);
    expect(normalizeHcKeySequence(['y', 'enter'])).toEqual(['y', 'enter']);
    expect(normalizeHcKeySequence('ctrl+c')).toEqual(['ctrl+c']);
  });

  it('resolves un-namespaced project slug for both local and remote PM records', () => {
    expect(resolvePmSlug(createMockPm())).toBe('orbit');
    expect(
      resolvePmSlug(
        createMockPm({
          name: 'dev/pm-galaxy',
          sourceName: 'pm-galaxy',
          slug: undefined,
          project: undefined,
        }),
      ),
    ).toBe('galaxy');
  });

  it('renders header, turn markdown, code block, thread spawn row, and settles question card + bell count on click', async () => {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    };
    const mockTerminals: HcTerminal[] = [
      {
        address: 't4',
        cwd: '/Users/user/repos/orbit',
        state: 'live',
        created_ms: Date.now() - 60_000,
        labels: { pm: 'orbit' },
        argv: ['claude'],
        status: { state: 'idle', app: 'claude' },
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: mockTerminals,
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return {
          events: createMockEvents(),
          from: 0,
          offset: 512,
          earlier: false,
        };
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
          <ProjectConversationView />
        </AppProvider>,
      );
    });

    // Wait for async bootstrap + events load
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Project Header renders quiet idle title trigger, context warning inside unified project menu (`175k` > 80% of `200k` -> near), and Bell badge = 1
    expect(container.querySelector('[data-testid="project-title-text"]')?.textContent).toBe('orbit');
    expect(container.querySelector('[data-testid="project-status-hint"]')).toBeNull();
    const metaTrigger = container.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement;
    expect(metaTrigger).toBeTruthy();
    await act(async () => {
      metaTrigger.click();
    });
    expect(container.querySelector('[data-testid="pm-meta-popover"]')?.textContent).toContain('175k');
    await act(async () => {
      metaTrigger.click();
    });
    const bellBadge = container.querySelector('[data-testid="bell-badge"]');
    expect(bellBadge?.textContent).toBe('1');

    // 2. Markdown code block + Question card options (`A`, `B`, `Recommended`) + `--why` note rendered
    expect(container.textContent).toContain('const ready = true;');
    expect(container.textContent).toContain('Use Ed25519 keys');
    expect(container.textContent).toContain('Asymmetric verification across edge workers');
    expect(container.textContent).toContain('Recommended');

    // 3. Clicking option A sends `【Auth token rotation】Use Ed25519 keys` and immediately decrements Bell badge to 0!
    const optAButton = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(optAButton).toBeTruthy();

    await act(async () => {
      optAButton.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sentArgs = pmExecSpy.mock.calls[0][0];
    expect(sentArgs[0]).toBe('project');
    expect(sentArgs[1]).toBe('send');
    expect(sentArgs[2]).toBe('orbit');
    expect(sentArgs).toContain('--msg-id');
    expect(sentArgs.some((a) => a.includes('【Auth token rotation】Use Ed25519 keys'))).toBe(true);

    // Bell badge immediately drops to 0 (unmounted when 0)
    expect(container.querySelector('[data-testid="bell-badge"]')).toBeNull();
  });

  it('shows PmBlockedBanner when PM terminal is blocked and sends normalized hcKeys on quick action', async () => {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createMockPm({ status: 'blocked', waiting: 0 })],
      tasks: [],
      events: [],
    };
    const blockedTerm: HcTerminal = {
      address: 't9',
      cwd: '/Users/user/repos/orbit',
      state: 'live',
      created_ms: Date.now() - 10_000,
      labels: { pm: 'orbit' },
      argv: ['claude'],
      status: { state: 'blocked', app: 'claude', kind: 'permission' },
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [blockedTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0, earlier: false });
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({
      text: 'Do you want to allow this bash command?\n1. Yes, allow once\n2. No, cancel',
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
          <ProjectConversationView />
        </AppProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-testid="pm-blocked-banner"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('permission');

    const allowBtn = container.querySelector(
      '[data-testid="pm-blocked-key-allow-enter"]',
    ) as HTMLButtonElement;
    expect(allowBtn).toBeTruthy();

    await act(async () => {
      allowBtn.click();
      await Promise.resolve();
    });

    expect(hcKeysSpy).toHaveBeenCalledWith('t9', ['enter']);
  });

  it('preserves draft when send fails, clears draft only after send succeeds, and opens Search overlay on Cmd+K', async () => {
    const pm = createMockPm({ waiting: 0 });
    const dKey = draftKey('pm', pm.name);
    saveDraft(dKey, { text: 'Initial saved draft', quotes: [], attachments: [] });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [pm],
      tasks: createMockTasks(),
      events: createMockEvents(),
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: createMockEvents(),
      from: 0,
      offset: 100,
      earlier: false,
    });

    // First send fails (PM offline), second send succeeds
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'PM session is offline' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"ok":true,"status":"accepted"}', stderr: '' });
    vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'offline',
    });

    let triggerSearch!: () => void;
    function SearchOpener() {
      const { setSearchOpen } = useApp();
      triggerSearch = () => setSearchOpen(true);
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <SearchOpener />
          <ProjectConversationView />
        </AppProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    expect(input.value).toBe('Initial saved draft');

    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    // Draft is preserved because send failed!
    expect(readDrafts()[dKey]?.text).toBe('Initial saved draft');

    // Now type a new message and succeed -> draft is cleared!
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(input, 'Ship release v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sendBtnAfter = container.querySelector(
      '[data-testid="composer-send-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtnAfter.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(2);
    expect(readDrafts()[dKey]).toBeUndefined();
    clearDraft(dKey);

    const sourceQueries = () => query.mock.calls.map(([sub]) => sub).filter(sub => ['library', 'memory'].includes(sub));
    expect(sourceQueries()).toEqual([]);

    // Open Project Search Overlay (`Cmd+K`)
    await act(async () => {
      triggerSearch();
    });

    const overlay = container.querySelector('[data-testid="project-search-overlay"]');
    expect(overlay).toBeTruthy();
    expect(sourceQueries()).toEqual(['library', 'memory']);
    expect(overlay?.textContent).toContain('Conversation stream polish');

    // Type query in search input -> finds message/question hit with highlighted match
    const searchInput = container.querySelector(
      '[data-testid="project-search-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      const inputSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      inputSetter?.call(searchInput, 'Ed25519');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(overlay?.textContent).toContain('Auth token rotation');
    expect(overlay?.querySelector('mark')?.textContent).toBe('Ed25519');
  });

  it('supports #thread mention autocomplete in Composer as a compact chip without dumping raw Markdown into textarea', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createMockPm({ waiting: 0 })],
      tasks: createMockTasks(),
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      offset: 0,
      earlier: false,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Check #15');
      input.setSelectionRange(9, 9);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const popup = container.querySelector('[data-testid="mention-popup"]');
    expect(popup).toBeTruthy();
    expect(popup?.textContent).toContain('Conversation stream polish');

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    // Textarea stays clean (no raw Markdown link exposed)
    expect(input.value).toBe('Check');
    expect(input.value).not.toContain('](thread:');

    // Selected thread appears as a compact chip above the textarea
    const chipStrip = container.querySelector('[data-testid="composer-mentions-strip"]');
    expect(chipStrip).toBeTruthy();
    const chip = chipStrip?.querySelector('[data-testid="pending-mention-chip"]') as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.dataset.mentionKey).toBe('thread:ui-polish');
    expect(chip.textContent).toContain('#15');
    expect(chip.textContent).toContain('Conversation stream polish');

    // Persisted in per-project draft
    const saved = readDrafts()[draftKey('pm', 'pm-orbit')];
    expect(saved?.text).toBe('Check');
    expect(saved?.mentions).toHaveLength(1);
    expect(saved?.mentions[0].wireText).toBe('[#15 Conversation stream polish](thread:ui-polish)');

    // Clicking × removes only the chip without touching textarea text
    const removeBtn = chip.querySelector('[data-testid="pending-mention-remove"]') as HTMLButtonElement;
    await act(async () => {
      removeBtn.click();
    });
    expect(container.querySelector('[data-testid="composer-mentions-strip"]')).toBeNull();
    expect(input.value).toBe('Check');

    clearDraft('pm:pm-orbit');
  });

  it('keeps a Windows IME commit in the draft and submits its thread chip and image once', async () => {
    const pm = createMockPm();
    const wireLink = '[@#2 测试线程](thread:issue-two)';
    const image = { path: '/tmp/1796116228128-image.png', name: 'image.png', bytes: 128, isImage: true };
    saveDraft(draftKey('pm', pm.name), { text: wireLink + ' 测试', attachments: [image] });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/test', pms: [pm], tasks: [], events: [] });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

    const sendButton = () => container.querySelector<HTMLButtonElement>('[data-testid="composer-send-btn"]')!;
    const onSubmit = vi.fn(async () => true);
    // Re-enter from another submit entry point before React commits the disabled button.
    onSubmit.mockImplementationOnce(async () => {
      sendButton().click();
      return false;
    });
    root = createRoot(container);
    await act(async () => root!.render(
      <AppProvider><Composer pm={pm} tasks={[]} onSubmit={onSubmit} /></AppProvider>,
    ));
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!;
    const enter = (props: KeyboardEventInit = {}) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...props }));

    await act(async () => {
      enter({ repeat: true }); // a held Enter outside the post-composition guard
      enter({ isComposing: true });
      enter({ keyCode: 229 });
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      enter();
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
      enter(); // the confirmation key can arrive after compositionend without IME flags
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '测试打');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    });
    await act(async () => { enter(); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const expectedPayload = expect.objectContaining({
      text: wireLink + ' 测试打',
      mentions: [expect.objectContaining({ target: 'issue-two' })],
      attachments: [image],
    });
    expect(onSubmit).toHaveBeenNthCalledWith(1, expectedPayload);
    expect(input.value).toBe('测试打'); // submission failed and draft was restored
    await act(async () => { sendButton().click(); });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenNthCalledWith(2, expectedPayload);
    expect(input.value).toBe('');
  });

  it('desktop Composer supports @ file/# thread chips, legacy draft hydration, paste lifting, wire assembly & send rollback', async () => {
    const pm = createMockPm({ name: 'pm-dudu', slug: 'dudu', waiting: 0 });
    const tasks: TaskRecord[] = [
      {
        id: 'dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma',
        pm: 'pm-dudu',
        number: 472,
        title: '经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max',
        status: 'done',
      },
    ];
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [pm],
      tasks,
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      files: ['src/components/conversation/Composer.tsx'],
    });

    // Pre-seed a legacy draft containing raw Markdown thread & file links
    const dKey = draftKey('pm', 'pm-dudu');
    saveDraft(dKey, {
      text: '[#472 经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max](thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma) 已经装了',
    });

    const submittedPayloads: Array<{ text: string; mentionsCount: number }> = [];
    let shouldSucceed = false;
    const onSubmit = vi.fn(async (payload) => {
      submittedPayloads.push({
        text: payload.text,
        mentionsCount: payload.mentions?.length ?? 0,
      });
      return shouldSucceed;
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <Composer pm={pm} tasks={tasks} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Legacy raw-markdown draft is auto-lifted into a chip while keeping clean prose in textarea
    const input = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    expect(input.value).toBe('已经装了');
    let chips = container.querySelectorAll('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain('#472');

    // Pasting a raw file link lifts it into a second compact chip without dumping Markdown into textarea
    await act(async () => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: {
          items: [],
          files: [],
          getData: (type: string) =>
            type === 'text/plain' ? '[@Composer.tsx](file:src/components/conversation/Composer.tsx) 顺便看下' : '',
        },
      });
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(pasteEvent);
    });

    chips = container.querySelectorAll('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(2);
    expect(chips[1].textContent).toContain('@Composer.tsx');
    expect(input.value).toBe('已经装了顺便看下');
    expect(input.value).not.toContain('](file:');

    // First send fails -> rolls back both chips and text cleanly
    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(submittedPayloads).toHaveLength(1);
    expect(submittedPayloads[0].text).toBe(
      '[#472 经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max](thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma) [@Composer.tsx](file:src/components/conversation/Composer.tsx) 已经装了顺便看下',
    );
    expect(submittedPayloads[0].mentionsCount).toBe(2);
    expect(container.querySelectorAll('[data-testid="pending-mention-chip"]')).toHaveLength(2);
    expect(input.value).toBe('已经装了顺便看下');

    // Second send succeeds -> clears chips, text, and persisted draft
    shouldSucceed = true;
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="composer-mentions-strip"]')).toBeNull();
    expect(input.value).toBe('');
    expect(readDrafts()[dKey]).toBeUndefined();
  });

  it('renders thread/library/bare-thread links with inline classes (no inline-flex blue box) and preserves nested inline code', async () => {
    const pm = createMockPm({ waiting: 0 });
    const tasks = createMockTasks();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [pm],
      tasks,
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MarkdownContent
            pm={pm}
            tasks={tasks}
            markdown={
              '只保留 [`dudu-app` iOS 端图片预览（单击退出 + 双击缩放 + 下拉关闭）](thread:ui-polish)，见 [设计文档](library:docs/spec.md) 与 #15。'
            }
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const threadAnchor = container.querySelector('a[href="thread:ui-polish"]') as HTMLAnchorElement;
    expect(threadAnchor).toBeTruthy();
    expect(threadAnchor.classList.contains('md-ref-link')).toBe(true);
    expect(threadAnchor.classList.contains('md-ref-link--thread')).toBe(true);
    expect(threadAnchor.style.display).not.toBe('inline-flex');
    expect(threadAnchor.style.backgroundColor).toBe('');
    expect(threadAnchor.querySelector('code')?.textContent).toBe('dudu-app');

    const docAnchor = container.querySelector('a[href="library:docs/spec.md"]') as HTMLAnchorElement;
    expect(docAnchor).toBeTruthy();
    expect(docAnchor.classList.contains('md-ref-link')).toBe(true);
    expect(docAnchor.classList.contains('md-ref-link--doc')).toBe(true);
    expect(docAnchor.style.display).not.toBe('inline-flex');

    const bareThreadBtn = container.querySelector('button.md-bare-thread') as HTMLButtonElement;
    expect(bareThreadBtn).toBeTruthy();
    expect(bareThreadBtn.textContent).toBe('#15');
    expect(bareThreadBtn.style.display).not.toBe('inline-flex');
  });

  it('renders message copy button to the left of quote button with copied feedback and execCommand fallback', async () => {
    vi.useFakeTimers();
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;
    try {
      const pm = createMockPm({ waiting: 0 });
      const tasks = createMockTasks();
      const events: LedgerEvent[] = [
        {
          at: '2026-11-28 22:49:00',
          type: 'user',
          text: 'User message payload for copy verification.',
          msg_id: 'u-copy-1',
        },
        {
          at: '2026-11-28 22:50:00',
          type: 'pm',
          by: 'hc:t4',
          text: 'PM reply **markdown** payload for copy verification.',
        },
      ];
      const blocks = timeline(events, [], { tasks, today: '2026-11-28' });

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/dudu-test',
        lang: 'zh',
        pms: [pm],
        tasks,
        events,
      });
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: [],
        machines: [],
      });

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <ConversationStream
              pm={pm}
              blocks={blocks}
              tasks={tasks}
              terminals={[]}
              isPmWorking={false}
              hasEarlier={false}
              loadingEarlier={false}
              earlierLoadedCount={0}
              onLoadEarlier={vi.fn()}
              onToggleReplyFold={vi.fn()}
              onAddQuote={vi.fn()}
              onAnswerQuestion={vi.fn()}
              onRetryPending={vi.fn()}
              lang="zh"
            />
          </AppProvider>,
        );
      });

      // 1. PM reply footer renders Copy button immediately right of timestamp and left of Quote
      const copyBtn = container.querySelector('[data-testid^="copy-message-btn-"]') as HTMLButtonElement;
      const quoteBtn = container.querySelector('[data-testid^="quote-message-btn-"]') as HTMLButtonElement;
      expect(copyBtn).toBeTruthy();
      expect(quoteBtn).toBeTruthy();
      expect(copyBtn.nextElementSibling).toBe(quoteBtn);
      expect(copyBtn.previousElementSibling?.tagName).toBe('SPAN');
      expect(copyBtn.textContent).toBe('复制');
      expect(quoteBtn.textContent).toBe('引用');

      // 2. Clicking PM Copy writes raw markdown, switches to 已复制, then reverts after 1500ms
      await act(async () => {
        copyBtn.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith('PM reply **markdown** payload for copy verification.');
      expect(copyBtn.textContent).toBe('已复制');

      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(copyBtn.textContent).toBe('复制');

      // 3. Settled user message renders Copy button and copies user text
      const userCopyBtn = container.querySelector('[data-testid^="copy-user-message-btn-"]') as HTMLButtonElement;
      expect(userCopyBtn).toBeTruthy();
      expect(userCopyBtn.textContent).toBe('复制');
      await act(async () => {
        userCopyBtn.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith('User message payload for copy verification.');
      expect(userCopyBtn.textContent).toBe('已复制');

      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(userCopyBtn.textContent).toBe('复制');

      // 4. WebView fallback: when navigator.clipboard.writeText rejects, execCommand('copy') succeeds
      writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
      const execCommand = vi.fn(() => true);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execCommand,
      });

      await act(async () => {
        copyBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copyBtn.textContent).toBe('已复制');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: originalExecCommand,
      });
      vi.useRealTimers();
    }
  });

  it('renders localized incident banner without fake x4/x5 count and drops spinner once recovery turn progresses', async () => {
    const pm = createMockPm();
    const baseMs = 1_760_000_000_000;
    const key = 'hc:local:term-1:42:10:W5';
    const events: LedgerEvent[] = [
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 0,
        step: 'classify_screen',
        reason: 'pty_frozen',
        at_ms: baseMs,
        text: 'Recovering (terminal screen stopped updating): checking terminal screen…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 1,
        step: 'interrupt_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 1_000,
        text: 'Recovering (terminal screen stopped updating): interrupting stuck turn…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 2,
        step: 'continue_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 2_000,
        text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'recovering',
        stage: 2,
        step: 'continue_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 3_000,
        text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
      },
    ];
    const baseProps = {
      pm,
      tasks: [],
      terminals: [],
      isPmWorking: true,
      hasEarlier: false,
      loadingEarlier: false,
      earlierLoadedCount: 0,
      onLoadEarlier: vi.fn(),
      onToggleReplyFold: vi.fn(),
      onAddQuote: vi.fn(),
      onAnswerQuestion: vi.fn(),
      onRetryPending: vi.fn(),
      lang: 'zh' as const,
    };

    root = createRoot(container);

    // 1. Active recovering without post-incident progress: localized Chinese step, spinning icon, no x4/x1
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            {...baseProps}
            blocks={timeline(events, [], pm, { lang: 'zh' })}
            pmTurnInfo={null}
          />
        </AppProvider>,
      );
    });
    const incEl = () => container.querySelector<HTMLElement>(`[data-item-key="incident:${key}"]`);
    expect(incEl()).toBeTruthy();
    expect(incEl()!.getAttribute('data-incident-tone')).toBe('recovering');
    expect(incEl()!.querySelector('.spin-icon')).toBeTruthy();
    expect(incEl()!.textContent).toContain('正在自动恢复');
    expect(incEl()!.textContent).toContain('续写上一轮');
    expect(incEl()!.textContent).not.toContain('continue_turn');
    expect(incEl()!.textContent).not.toContain('×4');
    expect(incEl()!.textContent).not.toContain('×1');

    // 2. Once pmTurnInfo reports post-incident tool progress, spinner disappears and label downgrades
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            {...baseProps}
            blocks={timeline(events, [], pm, { lang: 'zh' })}
            pmTurnInfo={{
              phase: 'working',
              health: 'ok',
              started_ms: baseMs + 4_000,
              last_activity_ms: baseMs + 6_000,
              activity: { kind: 'tool', tool: 'Bash', summary: 'git status', steps: 2 },
            }}
          />
        </AppProvider>,
      );
    });
    expect(incEl()!.getAttribute('data-incident-tone')).toBe('resumed');
    expect(incEl()!.querySelector('.spin-icon')).toBeNull();
    expect(incEl()!.textContent).toContain('已重新拉起，正在处理');
    expect(incEl()!.textContent).toContain('终端屏幕长时间无变化');

    // 3. Resolved with remote English text: localized Chinese, no x5, no spinner
    const resolvedEvents: LedgerEvent[] = [
      ...events,
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'resolved',
        stage: 3,
        step: 'restart_seat',
        reason: 'pty_frozen',
        folded: false,
        at_ms: baseMs + 115_000,
        text: 'Recovered from terminal screen stopped updating.',
      },
    ];
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            {...baseProps}
            isPmWorking={false}
            blocks={timeline(resolvedEvents, [], pm, { lang: 'zh' })}
            pmTurnInfo={null}
          />
        </AppProvider>,
      );
    });
    expect(incEl()!.getAttribute('data-incident-tone')).toBe('resolved');
    expect(incEl()!.querySelector('.spin-icon')).toBeNull();
    expect(incEl()!.textContent).toContain('已自动恢复 · 终端屏幕长时间无变化');
    expect(incEl()!.textContent).not.toContain('Recovered from');
    expect(incEl()!.textContent).not.toContain('×5');
    expect(incEl()!.textContent).not.toContain('×1');

    // 4. Two distinct incident_ids collapsed under the same key render ×2
    const repeatedEvents: LedgerEvent[] = [
      ...resolvedEvents,
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:11:W2:1760000200000',
        incident_class: 'W2',
        status: 'resolved',
        reason: 'silent',
        at_ms: baseMs + 200_000,
      },
    ];
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            {...baseProps}
            isPmWorking={false}
            blocks={timeline(repeatedEvents, [], pm, { lang: 'zh' })}
            pmTurnInfo={null}
          />
        </AppProvider>,
      );
    });
    expect(incEl()!.textContent).toContain('×2');
  });

  it('drops header bell badge immediately when a blocked task turns paused in conversation events and excludes 24h stale reminders', async () => {
    const pm = createMockPm({
      waiting: undefined,
      counts: { working: 0, waiting: 2, review: 1, proposed: 0, merged_today: 0 },
    });
    const staleTasks: TaskRecord[] = [
      {
        id: 'task-stay',
        number: 31,
        pm: 'pm-orbit',
        title: 'Choose deploy mode',
        status: 'blocked',
        answered: false,
        updated: '2026-12-12 10:00',
        asked_at: '2026-12-12 10:00',
        options: ['Local only', 'Canary'],
      },
      {
        id: 'task-paused',
        number: 32,
        pm: 'pm-orbit',
        title: 'Renew mobile cert',
        status: 'blocked',
        answered: false,
        updated: '2026-12-14 11:38',
        asked_at: '2026-12-14 11:38',
        options: ['Renew now', 'Hold'],
      },
    ];
    const events: LedgerEvent[] = [
      {
        at: '2026-12-12 10:00:10',
        type: 'thread',
        by: 'hc:t4',
        task: 'task-stay',
        status: 'blocked',
        title: 'Choose deploy mode',
        text: 'status=blocked; Choose deploy mode',
        options: ['Local only', 'Canary'],
      },
      {
        at: '2026-12-14 09:00:00',
        type: 'reminder',
        source: 'outbox',
        topic: 'stale',
        card: 'oc-stale-99',
        event_key: 'outbox:orbit:oc-stale-99',
        title: '1 item waiting on you for 24h+',
        items: [{ item: 'task:task-stay', kind: 'pending_confirmation', title: 'Choose deploy mode', idle_h: 24 }],
      },
      {
        at: '2026-12-14 11:38:12',
        type: 'thread',
        by: 'hc:t4',
        task: 'task-paused',
        status: 'blocked',
        title: 'Renew mobile cert',
        text: 'status=blocked; Renew mobile cert',
        options: ['Renew now', 'Hold'],
      },
      {
        at: '2026-12-14 11:55:22',
        type: 'thread',
        by: 'hc:t4',
        task: 'task-paused',
        status: 'paused',
        title: 'Renew mobile cert',
        text: 'status=paused; Paused by user request',
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [pm],
      tasks: staleTasks,
      events,
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't4',
          cwd: '/Users/user/repos/orbit',
          state: 'live',
          created_ms: Date.now() - 60_000,
          labels: { pm: 'orbit' },
          argv: ['claude'],
          status: { state: 'idle', app: 'claude' },
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') return { events, from: 0, offset: 512, earlier: false };
      return { files: [] };
    });
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{"ok":true,"status":"accepted"}',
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
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Bell badge must show 1 (only `task-stay`), NOT 2 (`task-paused` already paused, reminder excluded).
    expect(container.querySelector('[data-testid="bell-badge"]')?.textContent).toBe('1');

    // Answering `task-stay` immediately drops the bell badge to 0 even while `currentPending` is non-empty.
    const optA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(optA).toBeTruthy();
    await act(async () => {
      optA.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="bell-badge"]')).toBeNull();
  });
});
