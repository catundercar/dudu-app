import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { TaskRecord } from '../../../bridge/types';
import { loadCachedLocalImage, clearLocalImageCache } from '../../conversation/localImageCache';
import { buildTaskTree, readQuickPrefs, saveQuickPrefs, t } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MobileCache } from '../MobileCache';
import { MobileConversationView, MobileDiffView, MobileNewProjectSheet, MobileQuickConversationView, MobileShell, MobileWorkbenchSheet, mobileHostAdapter } from '../index';
import { PmModelSwitch } from '../../shared/PmModelSwitch';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const pm = { name: 'project-a', slug: 'project-a', repo: '', status: 'idle', kind: 'claude' };
const host = { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true };
const task: TaskRecord = { id: 'task-1', title: 'Task one', pm: pm.name, status: 'in_progress' };
const state = { home: '/ledger', lang: 'en', pms: [pm], tasks: [] as TaskRecord[], events: [] };
const term = (address: string) => ({ address, state: 'live', status: { state: 'working' }, labels: {}, argv: [], cwd: '', created_ms: 0 });
let root: Root;
let view: HTMLDivElement;
const render = (node: React.ReactNode) => act(async () => root.render(<AppProvider>{node}</AppProvider>));
const id = (name: string) => view.querySelector<HTMLElement>(`[data-testid="${name}"]`)!;
const click = (el: HTMLElement) => act(async () => el.click());
const button = (label: string) => Array.from(view.querySelectorAll('button')).find(el => el.textContent?.includes(label))!;
const type = (el: HTMLElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

beforeEach(() => {
  // The app caches the last project list per host; start each test without it.
  localStorage.clear();
  sessionStorage.clear();
  view = document.createElement('div');
  document.body.append(view);
  root = createRoot(view);
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
  vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([host]);
  vi.spyOn(mobileHostAdapter, 'getActiveHostId').mockResolvedValue(host.id);
  vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');
});
afterEach(() => {
  act(() => root.unmount());
  view.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps idle consistent after hydration and restores the latest message on request', async () => {
  await render(<MobileConversationView onBackToProjects={() => {}} />);
  expect(id('mobile-conv-project-dot').dataset.status).toBe('idle');
  expect(view.textContent).not.toContain('PM offline');
  const stream = id('mobile-conversation-scroll');
  Object.defineProperties(stream, { clientHeight: { value: 200 }, scrollHeight: { value: 1000 } });
  stream.scrollTop = 100;
  await act(async () => stream.dispatchEvent(new Event('scroll')));
  const floatingRow = id('mobile-composer-floating-row');
  expect(floatingRow.contains(id('mobile-workbench-btn'))).toBe(true);
  expect(floatingRow.contains(id('mobile-jump-bottom-btn'))).toBe(true);
  await click(button('Jump to latest'));
  expect(stream.scrollTop).toBe(1000);
  expect(button('Jump to latest')).toBeUndefined();
});

it('keeps the dispatch draft and restores a decision option after delivery fails', async () => {
  vi.mocked(tauriBridge.pmState).mockResolvedValue({ ...state, tasks: [{ ...task, status: 'blocked', options: ['Option A'] }] });
  vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 1, stdout: '', stderr: 'unavailable' });
  await render(<MobileShell />);
  await click(id('inbox-quick-opt-task-1-0'));
  expect(id('inbox-quick-opt-task-1-0')).toBeTruthy();
  expect(id('triage-settled-task-1')).toBeNull();
  const alert = id('mobile-home-settle-error');
  expect(alert.getAttribute('role')).toBe('alert');
  expect(
    Boolean(id('mobile-home-header').compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  await click(id('mobile-home-settle-error-dismiss'));
  expect(view.querySelector('[data-testid="mobile-home-settle-error"]')).toBeNull();
  await click(id('inbox-quick-composer-pill'));
  await type(id('inbox-quick-dispatch-textarea'), 'message-a');
  await click(id('inbox-quick-dispatch-send'));
  expect((id('inbox-quick-dispatch-textarea') as HTMLTextAreaElement).value).toBe('message-a');
  expect(id('inbox-quick-dispatch-sheet').textContent).toContain('Send failed');
});

it('shows only global settings from home and project controls from the conversation', async () => {
  await render(<MobileShell />);
  await click(id('mobile-brand-orb'));
  expect(id('mobile-project-info-sheet')).toBeTruthy();
  expect(id('advisor-scope-project')).toBeNull();
  expect(id('mobile-project-info-sheet').textContent).not.toContain('Coordinator Model');
  await click(id('info-sheet-backdrop'));
  await click(id('mobile-project-card-project-a'));
  await click(id('mobile-conv-project-pill'));
  expect(id('advisor-scope-project')).toBeTruthy();
});

it('requires explicit confirmation for a running PM and blocks recovery during startup', async () => {
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{"action":"rotate"}', stderr: '' });
  await render(<PmModelSwitch mobile pm={pm} pmTerm={term('t1')} lang="en" onRefresh={() => {}} />);
  await click(button('Switch PM model'));
  await click(button('Hand over and switch'));
  expect(exec).not.toHaveBeenCalled();
  await click(button('Cancel'));
  await click(button('Hand over and switch'));
  await click(button('Confirm switch'));
  expect(exec).toHaveBeenCalledTimes(1);
  vi.useFakeTimers();
  await render(<PmModelSwitch mobile pm={{ ...pm, status: 'starting' }} lang="en" onRefresh={() => {}} />);
  expect(view.textContent).toContain('starting');
  expect(view.querySelector('button')).toBeNull();
  await act(async () => { vi.advanceTimersByTime(20_000); });
  expect(button('Switch PM model')).toBeTruthy();
  expect(exec).toHaveBeenCalledTimes(1);
});

it('inherits child activity and reads the chosen reviewer or helper independently', async () => {
  const child = { ...task, id: 'task-2', parent: task.id, pane: 'hc:t2' };
  expect(buildTaskTree([task, child], [term('t2')], pm).roots[0].liveStatus).toBe('working');
  const review = { ...task, id: 'task-3', review_of: task.id, pane: 'hc:t3' };
  vi.mocked(tauriBridge.pmState).mockResolvedValue({ ...state, tasks: [
    { ...task, status: 'review', pane: 'hc:t1', helpers: [{ name: 'helper-a', terminal: 't4', status: 'running' }] }, review,
  ] });
  vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({ terminals: ['t1', 't3', 't4'].map(term), machines: [] });
  vi.mocked(tauriBridge.pmProjectQuery).mockImplementation(async (op, args = []) =>
    op === 'session' ? { items: [{ type: 'text', text: args[0] + ' reply' }] } : {});
  vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({ text: 'helper output', how: 'screen', complete: true });
  await render(<MobileWorkbenchSheet open onClose={() => {}} initialTarget={{ kind: 'thread', taskId: task.id, nonce: 1 }} />);
  const choices = () => Array.from(view.querySelectorAll<HTMLButtonElement>('.m-thread-agents button'));
  expect(choices()).toHaveLength(3);
  await click(choices()[1]);
  expect(id('mobile-thread-detail').textContent).toContain('task-3 reply');
  await click(choices()[2]);
  expect(tauriBridge.hcRead).toHaveBeenCalledWith('t4', 120);
  expect(id('mobile-thread-detail').textContent).toContain('helper output');
  expect(id('mobile-worker-composer')).toBeNull();
});

it('expands the half sheet within a panned keyboard viewport and restores it on dismissal', async () => {
  const vv = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, pageTop: 0 });
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('visualViewport', vv);
  await render(<MobileWorkbenchSheet open onClose={() => {}} />);
  expect(id('workbench-sheet-surface').dataset.detent).toBe('half');
  Object.assign(vv, { height: 508, offsetTop: 168, pageTop: 168 });
  await act(async () => vv.dispatchEvent(new Event('resize')));
  expect(id('workbench-sheet-surface').dataset.detent).toBe('full');
  expect(id('mobile-workbench-sheet').style.top).toBe('168px');
  expect(id('mobile-workbench-sheet').style.bottom).toBe('168px');
  Object.assign(vv, { height: 844, offsetTop: 0, pageTop: 0 });
  await act(async () => vv.dispatchEvent(new Event('resize')));
  expect(id('workbench-sheet-surface').dataset.detent).toBe('half');
});

it('refreshes the selected legacy patch and toggles long-line wrapping', async () => {
  let version = 0;
  vi.mocked(tauriBridge.pmProjectQuery).mockImplementation(async (_op, args = []) => {
    if (args.includes('--format')) throw new Error('unsupported_diff_format');
    if (args.includes('--file')) return { file: { path: 'file-a' }, lines: [
      { kind: 'hunk', text: '@@ -10000 +10000 @@' },
      { kind: 'add', text: 'change-' + (++version), newLine: 10000 },
    ] };
    return { state: 'ok', files: [{ path: 'file-a', status: 'M', insertions: 1 }] };
  });
  await render(<MobileDiffView slug={pm.slug} sourceTaskId={task.id} />);
  expect(view.textContent).toContain('change-1');
  await click(view.querySelector<HTMLButtonElement>('button[aria-label*="efresh"]')!);
  expect(view.textContent).toContain('change-2');
  await click(button('Wrap lines'));
  expect(button('Wrap lines').getAttribute('aria-pressed')).toBe('true');
});

it('retries only the remote attachment after a successful creation', async () => {
  vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({ terminals: [], machines: [
    { name: 'remote-a', id: 'remote-a', host: 'remote-a.example', version: '1', target: 'remote-a', state: 'connected' },
  ] });
  const start = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stderr: '', stdout: '{"name":"project-b","slug":"project-b","terminal":"t2"}' });
  const attach = vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({
    ok: true, spaceId: 'space-a', qualifiedSpaceId: 'remote-a/space-a', tabId: 'tab-a', terminal: 'remote-a/t2',
    spaceRenamed: true, tabRenamed: true, setSpaceOk: true,
  });
  const created = vi.fn();
  await render(<MobileNewProjectSheet open activeHost={host} connectionStatus="connected" onClose={() => {}} onCreated={created} />);
  await click(id('mobile-new-project-machine-remote-a'));
  await type(id('mobile-new-project-name'), 'project-b');
  await click(id('mobile-new-project-submit'));
  expect(id('mobile-new-project-error').textContent).toContain('unavailable');
  await click(id('mobile-new-project-submit'));
  expect(start.mock.calls.filter(([args]) => args[0] === 'start')).toHaveLength(1);
  expect(attach).toHaveBeenCalledTimes(2);
  expect(created).toHaveBeenCalledTimes(1);
});

it('releases replaced, least-recently-used and cleared previews exactly once', () => {
  const release = vi.fn();
  const cache = new MobileCache<string, string>(2, release);
  cache.set('a', 'preview-1').set('b', 'preview-2');
  cache.get('a');
  cache.set('c', 'preview-3').set('a', 'preview-4').set('a', 'preview-4');
  expect(cache.has('b')).toBe(false);
  cache.clear();
  expect(release.mock.calls.flat()).toEqual(['preview-2', 'preview-1', 'preview-3', 'preview-4']);
});

it('keeps the skeleton until the selected remote project hydrates', async () => {
  const values = new Map([['dudu.activeProject', 'remote-a/project-a']]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value) });
  let finish!: () => void;
  vi.mocked(tauriBridge.pmRemoteStates).mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ 'remote-a': state });
  }));
  await render(<MobileConversationView onBackToProjects={() => {}} />);
  expect(id('conversation-loading')).toBeTruthy();
  expect(view.textContent).not.toContain('No projects');
  await act(async () => finish());
  expect(id('mobile-conv-project-dot')).toBeTruthy();
});

it('revokes native upload previews at capacity and on host change', async () => {
  const { clearMobilePreviewUrls, getUploadedPreviewUrl } = await import('../mobileHostAdapter');
  clearMobilePreviewUrls();
  const revoke = vi.fn();
  let seq = 0;
  class PreviewURL extends URL {
    static createObjectURL() { return 'blob:preview-' + ++seq; }
    static revokeObjectURL = revoke;
  }
  vi.stubGlobal('URL', PreviewURL);
  vi.spyOn(tauriBridge, 'uploadBrowserFile').mockImplementation(async file => ({
    path: '/media/' + file.name, bytes: 1, name: file.name, isImage: true,
  }));
  const upload = (n: number) => mobileHostAdapter.uploadBrowserFile(new File(['a'], n + '.png', { type: 'image/png' }));
  for (let i = 0; i < 20; i++) await upload(i);
  getUploadedPreviewUrl('/media/0.png');
  await upload(20);
  expect(revoke.mock.calls.flat()).toEqual(['blob:preview-2']);
  await upload(0);
  expect(revoke).toHaveBeenLastCalledWith('blob:preview-1');
  clearMobilePreviewUrls();
  expect(revoke).toHaveBeenCalledTimes(22);
  expect(getUploadedPreviewUrl('/media/0.png')).toBeNull();
});

it('drops settled decisions on host change and never routes an old dispatch through the new terminal', async () => {
  const project = { ...pm, terminal: 't1' };
  let activeHost = host.id;
  let epoch = 0;
  let changed!: (id: string, epoch: number) => void;
  const connections = new Set<Parameters<typeof tauriBridge.onConnectionStatusChange>[0]>();
  vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation(fn => {
    connections.add(fn);
    return () => { connections.delete(fn); };
  });
  vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => activeHost);
  vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => epoch);
  vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation(fn => { changed = fn; return () => {}; });
  vi.mocked(tauriBridge.pmState).mockResolvedValue({ ...state, pms: [project], tasks: [
    { ...task, status: 'blocked', options: ['Option A'] },
  ] });
  const result = { code: 0, stdout: '{}', stderr: '' };
  let finish!: () => void;
  vi.spyOn(tauriBridge, 'pmExec').mockResolvedValueOnce(result).mockImplementation(
    () => new Promise(resolve => { finish = () => resolve({ ...result, code: 1 }); }),
  );
  const fallback = vi.spyOn(tauriBridge, 'hcSend');
  await render(<MobileShell />);
  await click(id('inbox-quick-opt-task-1-0'));
  expect(id('triage-settled-task-1')).toBeTruthy();
  await click(id('inbox-quick-composer-pill'));
  await type(id('inbox-quick-dispatch-textarea'), 'message-a');
  await click(id('inbox-quick-dispatch-send'));
  activeHost = 'host-b';
  await act(async () => {
    changed(activeHost, ++epoch);
    for (const fn of connections) fn('connected');
  });
  await act(async () => finish());
  expect(fallback).not.toHaveBeenCalled();
  expect(id('inbox-quick-opt-task-1-0')).toBeTruthy();
  expect(id('triage-settled-task-1')).toBeNull();
  expect(id('inbox-quick-dispatch-sheet')).toBeNull();
});

it('separates cached and in-flight image reads at identical paths across gateways', async () => {
  clearLocalImageCache();
  let gateway = 'host-a';
  vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => gateway);
  const png = (dataBase64: string) => ({ mime: 'image/png', dataBase64, bytes: 1 });
  let finish!: () => void;
  const read = vi.spyOn(tauriBridge, 'readLocalFileBase64')
    .mockResolvedValueOnce(png('YQ=='))
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(png('YQ==')); }))
    .mockResolvedValue(png('Yg=='));
  const load = (name: string) => loadCachedLocalImage('/media/' + name, 'remote-a');
  expect(await load('one.png')).toContain('YQ==');
  const late = load('two.png');
  gateway = 'host-b';
  expect(await load('one.png')).toContain('Yg==');
  expect(await load('two.png')).toContain('Yg==');
  finish();
  expect(await late).toBeNull();
  expect(await load('two.png')).toContain('Yg==');
  expect(read).toHaveBeenCalledTimes(4);
  clearLocalImageCache();
});

it('keeps a partially attached project open and retries only registration of the original Space', async () => {
  vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({ terminals: [], machines: [
    { name: 'remote-a', id: 'remote-a', host: 'remote-a.example', version: '1', target: 'remote-a', state: 'connected' },
  ] });
  const exec = vi.spyOn(tauriBridge, 'pmExec')
    .mockResolvedValueOnce({ code: 0, stderr: '', stdout: '{"name":"project-b","slug":"project-b","terminal":"t2"}' })
    .mockResolvedValueOnce({ code: 1, stderr: 'registration unavailable', stdout: '' })
    .mockResolvedValue({ code: 0, stderr: '', stdout: '{}' });
  const attach = vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue({
    ok: true, spaceId: 'space-a', qualifiedSpaceId: 'remote-a/space-a', tabId: 'tab-a', terminal: 'remote-a/t2',
    spaceRenamed: true, tabRenamed: true, setSpaceOk: false,
  });
  const created = vi.fn();
  await render(<MobileNewProjectSheet open activeHost={host} connectionStatus="connected" onClose={() => {}} onCreated={created} />);
  await click(id('mobile-new-project-machine-remote-a'));
  await type(id('mobile-new-project-name'), 'project-b');
  await click(id('mobile-new-project-submit'));
  expect(created).not.toHaveBeenCalled();
  expect(id('mobile-new-project-error').textContent).toContain('Remote registration failed');
  await click(button('Retry registration'));
  expect(created).not.toHaveBeenCalled();
  expect(id('mobile-new-project-error').textContent).toContain('registration unavailable');
  await click(button('Retry registration'));
  expect(created).toHaveBeenCalledTimes(1);
  expect(attach).toHaveBeenCalledTimes(1);
  expect(exec.mock.calls.map(([args]) => args[0])).toEqual(['start', 'project', 'project']);
  expect(exec.mock.calls.slice(1)).toEqual(Array(2).fill([
    ['project', 'set-space', 'project-b', 'space-a', '--space-name', 'project-b'], 'remote-a',
  ]));
});

it.each([
  ['host-b', 'connected', null],
  ['host-a', 'unreachable', null],
  ['host-a', 'connected', 'remote-a'],
] as const)('validates the remembered quick target for %s with machine state %s', async (gateway, connection, expected) => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value) });
  saveQuickPrefs({ machine: 'remote-a' }, 'host-a');
  expect(readQuickPrefs('host-b').machine).toBe('');
  vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue(gateway);
  vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({ terminals: [], machines: [
    { name: 'remote-a', id: 'remote-a', host: 'remote-a.example', version: '1', target: 'remote-a', state: connection },
  ] });
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 1, stdout: '', stderr: 'unavailable' });
  await render(<MobileShell />);
  await click(id('inbox-quick-composer-pill'));
  await click(id('quick-dispatch-proj-__no_workspace__'));
  await type(id('inbox-quick-dispatch-textarea'), 'message-a');
  await click(id('inbox-quick-dispatch-send'));
  expect(exec.mock.calls.find(([args]) => args[0] === 'quick')?.[1]).toBe(expected);
});

it('shows home loading until both initial project inventories settle, then shows the empty state', async () => {
  let local!: () => void;
  let remote!: () => void;
  vi.mocked(tauriBridge.pmState).mockImplementation(() => new Promise(resolve => { local = () => resolve({ ...state, pms: [] }); }));
  vi.mocked(tauriBridge.pmRemoteStates).mockImplementation(() => new Promise(resolve => { remote = () => resolve({}); }));
  await render(<MobileShell />);
  expect(id('mobile-projects-loading')).toBeTruthy();
  expect(id('mobile-projects-loading').querySelectorAll('.m-project-skeleton-row')).toHaveLength(3);
  expect(id('mobile-empty-new-project-btn')).toBeNull();
  await act(async () => local());
  expect(id('mobile-projects-loading')).toBeTruthy();
  expect(id('mobile-empty-new-project-btn')).toBeNull();
  await act(async () => remote());
  expect(id('mobile-projects-loading')).toBeNull();
  expect(id('mobile-empty-new-project-btn')).toBeTruthy();
});

it('follows composer and keyboard resizes only while the quick conversation is pinned', async () => {
  const session = { id: 'quick-a', title: 'Quick A', title_source: 'user', status: 'idle', profile: '', kind: 'claude',
    model: '', effort: '', terminal: '', pane: '', cwd: '', turn_count: 1, scratch_files_count: 0,
    created_at: '', updated_at: '', last_active_ms: 0 };
  vi.mocked(tauriBridge.pmState).mockResolvedValue({ ...state, quick_sessions: [session] });
  vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({ items: [] });
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly update: () => void) {}
    observe(el: HTMLElement) { if (el.dataset.testid === 'quick-conv-scroll') resize = this.update; }
    disconnect() {}
  });
  const vv = Object.assign(new EventTarget(), { height: 844, pageTop: 0, offsetTop: 0 });
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('visualViewport', vv);
  await render(<MobileQuickConversationView quickId={session.id} initialSession={session} onBack={() => {}} onDeleted={() => {}} onPromoted={() => {}} />);
  const stream = id('quick-conv-scroll');
  let height = 726;
  let top = 0;
  Object.defineProperties(stream, {
    scrollHeight: { value: 1600 }, clientHeight: { get: () => height },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.min(1600 - height, y); } },
  });
  await act(async () => resize());
  expect(top).toBe(874);
  height = 650;
  await type(id('quick-conv-input'), 'line-a\n'.repeat(12));
  expect(top).toBe(950);
  height = 318;
  vv.height = 508;
  await act(async () => vv.dispatchEvent(new Event('resize')));
  expect(top).toBe(1282);
  top -= 180;
  await act(async () => stream.dispatchEvent(new Event('scroll')));
  height += 128;
  await act(async () => resize());
  expect(top).toBe(1102);
});

it('uses amber wait semantic dot for polling fallback and resolves copy/copied i18n keys', async () => {
  vi.mocked(mobileHostAdapter.getConnectionStatus).mockResolvedValue('polling');
  await render(<MobileShell />);
  const pill = id('active-host-pill');
  expect(pill.textContent).toContain('Syncing (fallback)');
  const dot = pill.querySelector<HTMLElement>('span');
  expect(dot?.style.backgroundColor).toBe('var(--m-dot-wait)');
  expect(t('zh', 'copy')).toBe('复制');
  expect(t('zh', 'copied')).toBe('已复制');
  expect(t('en', 'copy')).toBe('Copy');
  expect(t('en', 'copied')).toBe('Copied');
});

it('falls back to live terminal screen when an Agy worker has no session yet, and keeps a selected helper locked after timeout', async () => {
  const pmHelper = {
    name: 'helper-a',
    terminal: 't4',
    status: 'running',
    kind: 'agy',
    for_task: task.id,
    result: 'Helper summary after timeout',
  };
  let helperStatus = 'running';
  let helperLive = true;
  let onLedger!: Parameters<typeof tauriBridge.onLedgerChanged>[0];
  let onHc!: Parameters<typeof tauriBridge.onHcEvent>[0];
  vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
    onLedger = cb;
    return () => {};
  });
  vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
    onHc = cb;
    return () => {};
  });
  vi.mocked(tauriBridge.pmState).mockImplementation(async () => ({
    ...state,
    pms: [{ ...pm, helpers: [{ ...pmHelper, status: helperStatus }] }],
    tasks: [{ ...task, status: 'in_progress', pane: 'hc:t1', worker: { kind: 'agy', model: 'default' } }],
  }));
  vi.mocked(tauriBridge.hcTerminals).mockImplementation(async () => ({
    terminals: [
      term('t1'),
      ...(helperLive ? [{ ...term('t4'), status: { state: 'blocked', app: 'agy' }, labels: { helper: 'helper-a', 'helper.task': task.id } }] : []),
    ],
    machines: [],
  }));
  const querySpy = vi.mocked(tauriBridge.pmProjectQuery).mockImplementation(async (op, args = []) => {
    if (op === 'session') throw new Error(`no session found for task ${args[0]}`);
    return {};
  });
  const hcReadSpy = vi.spyOn(tauriBridge, 'hcRead').mockImplementation(async (addr) => {
    if (addr === 't1') return { text: 'Agy worker waiting for approval', how: 'screen', complete: true };
    if (addr === 't4' && helperLive) return { text: 'Helper waiting on user input', how: 'screen', complete: true };
    throw new Error('terminal closed');
  });

  await render(<MobileWorkbenchSheet open onClose={() => {}} initialTarget={{ kind: 'thread', taskId: task.id, nonce: 1 }} />);

  // 1. Live Agy worker with `no session found` renders live terminal fallback instead of dead error card
  expect(hcReadSpy).toHaveBeenCalledWith('t1', 120);
  expect(id('mobile-thread-detail').textContent).toContain('Agy worker waiting for approval');
  expect(view.querySelector('[data-testid="mobile-thread-session-error"]')).toBeNull();
  expect(id('mobile-thread-session-source').textContent).toContain('Live terminal output');

  // 2. Switching to helper calls hcRead('t4', 120) without calling pmProjectQuery('session', [task.id])
  const sessionCallsBefore = querySpy.mock.calls.filter(([op]) => op === 'session').length;
  const choices = () => Array.from(view.querySelectorAll<HTMLButtonElement>('.m-thread-agents button'));
  expect(choices()).toHaveLength(2);
  await click(choices()[1]);
  expect(hcReadSpy).toHaveBeenCalledWith('t4', 120);
  expect(id('mobile-thread-detail').textContent).toContain('Helper waiting on user input');
  expect(querySpy.mock.calls.filter(([op]) => op === 'session').length).toBe(sessionCallsBefore);

  // 3. Helper times out and its terminal exits: stays locked on helper and shows helper summary instead of snapping to Worker
  helperStatus = 'timeout';
  helperLive = false;
  await act(async () => {
    onHc({ method: 'snapshot', params: { terminals: [term('t1')] } });
    onLedger({ kind: 'pms', paths: ['pms/project-a.json'] });
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(choices()[1]?.getAttribute('aria-pressed')).toBe('true');
  expect(id('mobile-thread-detail').textContent).toContain('Helper summary after timeout');
  expect(id('mobile-thread-session-source').textContent).toContain('Helper summary');
  expect(querySpy.mock.calls.filter(([op]) => op === 'session').length).toBe(sessionCallsBefore);
});

it('renders mobile hcRead live fallback and helper output in plain monospace <pre> without Markdown <del>/<em> parsing while keeping structured transcripts on Markdown', async () => {
  const rawTerminalOutput = [
    '● Read(~/.herdr/worktrees/project-a/feat-demo/server/internal/acp/protocol.go)',
    '● Read(~/.herdr/worktrees/project-a/feat-demo/server/internal/acp/conn.go)',
    '● Check foo_bar_baz and *star_marker* and # raw_heading',
  ].join('\n');
  const helperTerminalOutput = [
    '● Read(~/.herdr/worktrees/project-a/helper/a.ts)',
    '● Read(~/.herdr/worktrees/project-a/helper/b.ts) foo_bar',
  ].join('\n');

  const fallbackTask: TaskRecord = {
    id: 'task-mobile-hcread-pre',
    title: 'Mobile fallback pre',
    pm: pm.name,
    status: 'in_progress',
    pane: 'hc:t91',
    worker: { kind: 'agy', model: 'default' },
  };
  const transcriptTask: TaskRecord = {
    id: 'task-mobile-transcript-md',
    title: 'Mobile transcript markdown',
    pm: pm.name,
    status: 'in_progress',
    pane: 'hc:t92',
    worker: { kind: 'claude', model: 'sonnet' },
  };
  const pmHelper = {
    name: 'helper-pre',
    terminal: 't94',
    task: fallbackTask.id,
    status: 'running',
    kind: 'agy',
    prompt: 'Inspect workspace',
  };

  vi.mocked(tauriBridge.pmState).mockResolvedValue({
    ...state,
    pms: [{ ...pm, helpers: [pmHelper] }],
    tasks: [fallbackTask, transcriptTask],
  });
  vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({
    terminals: [
      term('t91'),
      { ...term('t94'), labels: { helper: 'helper-pre', 'helper.task': fallbackTask.id } },
    ],
    machines: [],
  });
  vi.mocked(tauriBridge.pmProjectQuery).mockImplementation(async (op, args = []) => {
    if (op === 'session' && args[0] === fallbackTask.id) {
      throw new Error(`no session found for task ${fallbackTask.id}`);
    }
    if (op === 'session' && args[0] === transcriptTask.id) {
      return {
        items: [{ type: 'text', text: 'Real ~~strike~~ and _emphasis_', at: '2026-04-17T08:00:00Z' }],
        from: 0,
        earlier: false,
      };
    }
    return {};
  });
  vi.spyOn(tauriBridge, 'hcRead').mockImplementation(async (addr) => ({
    text: addr === 't94' ? helperTerminalOutput : rawTerminalOutput,
    how: 'screen',
    complete: true,
  }));

  await render(
    <MobileWorkbenchSheet
      open
      onClose={() => {}}
      initialTarget={{ kind: 'thread', taskId: fallbackTask.id, nonce: 10 }}
    />,
  );

  // 1. Worker hcRead fallback renders in <pre> with zero <del>/<em>/<strong>/<h1> tags
  const pane = id('mobile-thread-subtab-pane');
  const pre = pane.querySelector<HTMLElement>('[data-testid="mobile-thread-terminal-pre"]');
  expect(pre).toBeTruthy();
  expect(pre?.tagName).toBe('PRE');
  expect(pre?.style.whiteSpace).toBe('pre-wrap');
  expect(pre?.style.overflowWrap).toBe('anywhere');
  expect(pre?.textContent).toBe(rawTerminalOutput);
  expect(pane.querySelectorAll('del')).toHaveLength(0);
  expect(pane.querySelectorAll('em')).toHaveLength(0);
  expect(pane.querySelectorAll('strong')).toHaveLength(0);
  expect(pane.querySelectorAll('h1')).toHaveLength(0);

  // 2. Switching to Helper hcRead also renders in plain <pre> with zero <del>/<em>
  const choices = Array.from(view.querySelectorAll<HTMLButtonElement>('.m-thread-agents button'));
  expect(choices).toHaveLength(2);
  await click(choices[1]);

  const helperPre = id('mobile-thread-subtab-pane').querySelector<HTMLElement>(
    '[data-testid="mobile-thread-terminal-pre"]',
  );
  expect(helperPre).toBeTruthy();
  expect(helperPre?.tagName).toBe('PRE');
  expect(helperPre?.textContent).toBe(helperTerminalOutput);
  expect(id('mobile-thread-subtab-pane').querySelectorAll('del')).toHaveLength(0);
  expect(id('mobile-thread-subtab-pane').querySelectorAll('em')).toHaveLength(0);

  // 3. Structured transcript thread still renders Markdown
  await render(
    <MobileWorkbenchSheet
      open
      onClose={() => {}}
      initialTarget={{ kind: 'thread', taskId: transcriptTask.id, nonce: 11 }}
    />,
  );
  const mdPane = id('mobile-thread-subtab-pane');
  expect(mdPane.querySelector('[data-testid="mobile-thread-terminal-pre"]')).toBeNull();
  expect(mdPane.querySelector('del')?.textContent).toBe('strike');
  expect(mdPane.querySelector('em')?.textContent).toBe('emphasis');
});
