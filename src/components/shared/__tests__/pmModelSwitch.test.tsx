import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { ProjectConversationView } from '../../conversation/ProjectConversationView';
import { MobileConversationView } from '../../mobile/MobileConversationView';
import { ProjectHeader } from '../../conversation/ProjectHeader';
import { PmBlockedBanner } from '../../conversation/PmBlockedBanner';
import { MobileProjectInfoSheet } from '../../mobile/MobileProjectInfoSheet';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let view: HTMLDivElement;
let root: Root;
const remotePm: PmRecord = {
  name: 'remote-a/pm-project-a', slug: 'remote-a/project-a', display_name: 'Example',
  machine: 'remote-a', repo: '/tmp/project-a', kind: 'claude', model: 'opus',
};
function terminal(state: string): HcTerminal {
  return { address: 'remote-a/t1', state: 'live', argv: ['claude'], created_ms: 1,
    cwd: remotePm.repo, labels: { pm: 'project-a' }, status: { state, app: 'claude' } };
}
function button(text: string) {
  const match = Array.from(view.querySelectorAll('button')).find(el => el.textContent === text);
  expect(match, text).toBeTruthy();
  return match!;
}
async function click(text: string) {
  await act(async () => { button(text).click(); });
}
const ok = { code: 0, stdout: '{"action":"rotate","messages":[]}', stderr: '' };
beforeEach(() => {
  view = document.createElement('div');
  document.body.append(view);
  root = createRoot(view);
});
afterEach(async () => {
  await act(async () => root.unmount());
  view.remove();
  vi.restoreAllMocks();
});

it('recovers from failed authentication on the recovery banner and can retry after a failed model choice', async () => {
  vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({ text: 'Not logged in · run /login', complete: true, how: 'screen' });
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValueOnce({
    code: 1, stdout: '', stderr: 'model unavailable',
  }).mockResolvedValue(ok);
  await act(async () => root.render(<AppProvider>
    <PmBlockedBanner pm={remotePm} pmTerm={terminal('blocked')} lang="en" />
  </AppProvider>));
  expect(view.querySelector('[data-testid="pm-blocked-banner"]')?.textContent).toContain('/login');
  await click('Switch PM model / agent');
  expect(button('Claude').getAttribute('aria-pressed')).toBe('true');
  await click('Codex');
  await click('gpt-5-codex');
  await click('Restart with selection');
  expect(view.querySelector('[role="alert"]')?.textContent).toBe('model unavailable');
  await click('agy');
  expect(view.querySelector('input')?.value).toBe('');
  await click('Restart with selection');
  expect(exec.mock.calls).toEqual([
    [['switch-session', 'project-a', 'codex', 'gpt-5-codex', 'recover'], 'remote-a'],
    [['switch-session', 'project-a', 'agy', '', 'recover'], 'remote-a'],
  ]);
  expect(view.querySelector('[role="status"]')?.textContent).toMatch(/requested/);
});

it('shows a collapsed recovery control for a confirmed offline project', async () => {
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue(ok);
  await act(async () => root.render(<AppProvider>
    <PmBlockedBanner pm={{ ...remotePm, repo: '', status: 'offline', turn: { phase: 'offline' } }} lang="en" />
  </AppProvider>));
  expect(view.textContent).toContain('PM offline');
  expect(view.querySelector('input')).toBeNull();
  await click('Switch PM model / agent');
  await click('Codex');
  await click('Restart with selection');
  expect(exec).toHaveBeenCalledWith(['switch-session', 'project-a', 'codex', '', 'handover'], 'remote-a');
});

it.each([
  { status: 'working' },
  { status: 'idle' },
  { status: 'offline', turn: { phase: 'starting' } },
  {},
])('keeps recovery hidden without a confirmed offline or login state', async state => {
  await act(async () => root.render(<AppProvider>
    <PmBlockedBanner pm={{ ...remotePm, ...state }} lang="en" />
  </AppProvider>));
  expect(view.textContent).not.toContain('PM offline');
  expect(view.querySelector('button')).toBeNull();
});

it('removes an expanded recovery panel when the session comes online', async () => {
  const exec = vi.spyOn(tauriBridge, 'pmExec')
    .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'PM started, but Space labeling failed.' })
    .mockResolvedValueOnce({ ...ok, stdout: '{"action":"attach","messages":[]}' });
  const renderState = async (online: boolean) => act(async () => root.render(<AppProvider>
    <PmBlockedBanner pm={{ ...remotePm, status: online ? 'working' : 'offline' }}
      pmTerm={online ? terminal('working') : undefined} lang="en" />
  </AppProvider>));
  await renderState(false);
  await click('Switch PM model / agent');
  await click('Codex');
  await click('Restart with selection');
  expect(view.querySelector('[role="alert"]')?.textContent).toContain('Space labeling failed');
  await renderState(true);
  expect(view.textContent).not.toContain('Switch PM model');
  await renderState(false);
  expect(view.querySelector('input')).toBeNull();
  expect(exec).toHaveBeenCalledTimes(1);
});

it('switches an already running local PM model from the desktop status popover', async () => {
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/test', pms: [], tasks: [], events: [], lang: 'en' });
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue(ok);
  await act(async () => root.render(<AppProvider><ProjectHeader
    pm={{ ...remotePm, slug: 'project-a', kind: undefined, agent: 'claude', model: undefined, machine: undefined }}
    pmTerm={{ ...terminal('working'), foreground: { pid: 1, cwd: '/tmp', name: 'claude', argv: ['claude', '--model', 'opus'] } }} liveStatus="working"
    isTurnWorking bellBadgeCount={0} onBellClick={vi.fn()} projectSlug="project-a" />
  </AppProvider>));
  await act(async () => view.querySelector<HTMLButtonElement>('[data-testid="pm-meta-trigger"]')!.click());
  await click('Switch PM model / agent');
  expect(view.querySelector('input[aria-label="Model"]')).toHaveProperty('value', 'opus');
  await click('sonnet');
  await click('Hand over and switch');
  expect(exec).toHaveBeenCalledWith(['switch-session', 'project-a', 'claude', 'sonnet', 'handover'], null);
});

it('selects an agent and a model from the target host in mobile project settings', async () => {
  const exec = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue(ok);
  await act(async () => root.render(<MobileProjectInfoSheet open pm={remotePm} pmTerm={terminal('idle')}
    profiles={[{ kind: 'agy', model: 'remote-neon', effort: 'high', name: 'neon' }]}
    activeHost={null} connectionStatus="connected" theme="paper" lang="en" onRefresh={vi.fn()}
    onClose={vi.fn()} onToggleTheme={vi.fn()} onToggleLang={vi.fn()} onOpenTokens={vi.fn()} onOpenHostSwitcher={vi.fn()} />));
  await click('Switch PM model / agent');
  await click('agy');
  await click('remote-neon');
  await click('Hand over and switch');
  expect(exec).toHaveBeenCalledWith(['switch-session', 'project-a', 'agy', 'remote-neon', 'handover'], 'remote-a');
});

it.each(['mobile', 'desktop'])('waits for conversation and terminal hydration on %s', async platform => {
  const pm = { name: 'pm-example', slug: 'example', repo: '', status: 'offline' };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/sample', pms: [pm], tasks: [], events: [], lang: 'en' });
  let finishTerminals!: () => void;
  vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(() => new Promise(resolve => {
    finishTerminals = () => resolve({ terminals: [], machines: [] });
  }));
  let finishEvents!: () => void;
  const events = new Promise(resolve => { finishEvents = () => resolve({ events: [] }); });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (op) => op === 'events' ? events : []);
  await act(async () => root.render(<AppProvider>
    {platform === 'mobile' ? <MobileConversationView onBackToProjects={() => {}} /> : <ProjectConversationView />}
  </AppProvider>));
  const panel = () => view.querySelector('section[aria-label="Switch PM model / agent"]');
  expect(panel()).toBeNull();
  if (platform === 'desktop') {
    const headerButton = view.querySelector<HTMLButtonElement>('[data-testid="pm-meta-trigger"]')!;
    await act(async () => headerButton.click());
    expect(panel()).toBeNull();
    expect(view.textContent).not.toContain('Start PM');
    await act(async () => headerButton.click());
  }
  await act(async () => platform === 'mobile' ? finishEvents() : finishTerminals());
  expect(panel()).toBeNull();
  await act(async () => platform === 'mobile' ? finishTerminals() : finishEvents());
  expect(panel()?.textContent).toContain('PM offline');
  expect(panel()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
});

it('keeps cached history visible but waits for the new desktop read before allowing recovery', async () => {
  const pm = { name: 'sample', slug: 'sample', repo: '', status: 'offline' };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/sample', pms: [pm], tasks: [], events: [], lang: 'en' });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  const history = { events: [{ type: 'user', text: 'Cached message', seq: 1 }], offset: 10 };
  let finishRead!: (result: unknown) => void;
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async op => op === 'events' ? history : []);
  const renderChat = (open: boolean) => act(async () => root.render(<AppProvider>
    {open && <ProjectConversationView />}
  </AppProvider>));
  await renderChat(true);
  await click('Switch PM model / agent');
  expect(view.textContent).toContain('Restart with selection');
  for (const result of [{}, history]) {
    await renderChat(false);
    query.mockImplementation(async op => op === 'events' ? new Promise(resolve => { finishRead = resolve; }) : []);
    await renderChat(true);
    expect(view.textContent).toContain('Cached message');
    const trigger = view.querySelector<HTMLButtonElement>('[data-testid="pm-meta-trigger"]')!;
    await act(async () => trigger.click());
    expect(view.textContent).not.toContain('Switch PM model / agent');
    expect(view.textContent).not.toContain('Start PM');
    await act(async () => trigger.click());
    await act(async () => finishRead(result));
    expect(view.textContent.includes('Switch PM model / agent')).toBe('events' in result);
  }
  expect(button('Switch PM model / agent').getAttribute('aria-expanded')).toBe('false');
});

it.each(['mobile', 'desktop'])('offers offline recovery with an unanswered task on %s', async platform => {
  const pm = { name: 'sample', slug: 'sample', repo: '', status: 'offline', waiting: 1 };
  const task = { id: 'task-a', pm: 'sample', title: 'Pending decision', status: 'blocked' };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/sample', pms: [pm], tasks: [task], events: [], lang: 'en' });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async op => op === 'events' ? { events: [] } : []);
  await act(async () => root.render(<AppProvider>
    {platform === 'mobile' ? <MobileConversationView onBackToProjects={() => {}} /> : <ProjectConversationView />}
  </AppProvider>));
  expect(view.textContent).toContain('PM offline');
  expect(button('Switch PM model / agent').getAttribute('aria-expanded')).toBe('false');
  await click('Switch PM model / agent');
  expect(view.textContent).toContain('Restart with selection');
});

it.each(['mobile', 'desktop'])('keeps terminal approval usable when the conversation read fails on %s', async platform => {
  const pm = { name: 'pm-sample', slug: 'sample', repo: '', terminal: 't1', status: 'blocked' };
  const term = { ...terminal('blocked'), address: 't1', labels: { pm: 'sample' }, status: { state: 'blocked', kind: 'permission' } };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/tmp/sample', pms: [pm], tasks: [], events: [], lang: 'en' });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [term], machines: [] });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async op => {
    if (op === 'events') throw new Error('History unavailable');
    return [];
  });
  vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({ text: 'Allow command?', complete: true, how: 'screen' });
  const keys = vi.spyOn(tauriBridge, 'hcKeys').mockResolvedValue(ok);
  await act(async () => root.render(<AppProvider>
    {platform === 'mobile' ? <MobileConversationView onBackToProjects={() => {}} /> : <ProjectConversationView />}
  </AppProvider>));
  expect(view.textContent).toContain('History unavailable');
  expect(view.textContent).not.toContain('Switch PM model / agent');
  const id = platform === 'mobile' ? 'mobile-quick-key-allow-enter' : 'pm-blocked-key-allow-enter';
  const allow = view.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(allow).toBeTruthy();
  await act(async () => allow!.click());
  expect(keys).toHaveBeenCalledWith('t1', ['enter']);
});
