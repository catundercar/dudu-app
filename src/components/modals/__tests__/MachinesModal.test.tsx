// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcMachine } from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { MachinesModal } from '../MachinesModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const machine = (over: Partial<HcMachine>): HcMachine => ({
  name: 'dev',
  target: 'dev',
  id: 'id-dev',
  host: 'dev-host',
  version: '0.1.22',
  state: 'connected',
  ...over,
});

function mockHost(machines: HcMachine[], { remote = false } = {}) {
  let list = machines;
  vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
  vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(remote);
  vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
    platform: 'macos',
    homeDir: '/home/demo',
    ledgerHome: '/home/demo/.dudu',
    hcAvailable: true,
    hcPath: '/bin/hc',
    hcVersion: '0.1.22',
    pythonPath: '/py',
    pmlibAvailable: true,
    pmlibVersion: '0.1.0',
    gitAvailable: true,
    gitPath: '/usr/bin/git',
    gitVersion: '2.47',
  });
  // An existing project, so the first-run setup stays out of the way.
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
    home: '/home/demo/.dudu',
    lang: 'en',
    pms: [{ name: 'web', repo: '/home/demo/web' }] as never,
    tasks: [],
    events: [],
  });
  const remoteStates = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
  const terminals = vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({ terminals: [], machines: list }));
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });
  const add = vi.spyOn(tauriBridge, 'hcMachineAdd');
  const test = vi.spyOn(tauriBridge, 'hcMachineTest');
  const rename = vi.spyOn(tauriBridge, 'hcMachineRename');
  const remove = vi.spyOn(tauriBridge, 'hcMachineRemove');
  const update = vi.spyOn(tauriBridge, 'hcMachineUpdate');
  const terminal = vi.spyOn(tauriBridge, 'openExternalTerminal').mockResolvedValue();
  return {
    add,
    test,
    rename,
    remove,
    update,
    terminal,
    remoteStates,
    terminals,
    setList: (next: HcMachine[]) => {
      list = next;
    },
  };
}

function Opener() {
  const { setMachinesModalOpen } = useApp();
  return (
    <button type="button" data-testid="open-machines" onClick={() => setMachinesModalOpen(true)}>
      open
    </button>
  );
}

describe('MachinesModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await act(async () => Promise.resolve());
  };
  const click = async (id: string) => {
    const el = q(id);
    expect(el, id).toBeTruthy();
    await act(async () => el?.click());
    await flush();
  };
  const type = async (id: string, value: string) => {
    const el = q<HTMLInputElement>(id)!;
    expect(el, id).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const key = async (id: string, k: string) => {
    await act(async () => {
      q(id)!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    });
    await flush();
  };

  async function open() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <AppProvider>
          <Opener />
          <MachinesModal />
        </AppProvider>,
      );
    });
    await flush();
    await click('open-machines');
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('dudu.lang', 'en');
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('points at hc machine add when empty and adds a machine with hc install on', async () => {
    const host = mockHost([]);
    await open();
    expect(q('machines-empty')?.textContent).toContain('hc machine add');
    expect(q('machines-empty')?.textContent).not.toContain('hc remote');

    await click('machines-add-open');
    expect(q<HTMLInputElement>('machines-add-install')?.checked).toBe(true);
    expect(q<HTMLInputElement>('machines-add-temp')?.checked).toBe(false);

    // --via without a name is caught before hc runs.
    await click('machines-add-advanced');
    await type('machines-add-via', 'ssh -p 2222 box');
    await click('machines-add-submit');
    expect(q('machines-add-error')?.textContent).toContain('--via needs a name');
    expect(host.add).not.toHaveBeenCalled();
    await type('machines-add-via', '');

    host.add.mockResolvedValueOnce({
      ok: false,
      error: { kind: 'unreachable', message: 'cannot reach vps', hint: 'check that `ssh vps` logs in' },
    });
    await type('machines-add-target', 'vps');
    await click('machines-add-submit');
    expect(q('machines-add-error')?.textContent).toContain('check that `ssh vps` logs in');

    host.add.mockResolvedValueOnce({ ok: true, result: { name: 'vps', state: 'connecting' } });
    await click('machines-add-temp');
    await type('machines-add-session', 'work');
    const before = host.terminals.mock.calls.length;
    host.setList([machine({ name: 'vps', id: 'id-vps', state: 'connecting', temporary: true })]);
    await click('machines-add-submit');
    expect(host.add).toHaveBeenLastCalledWith({
      target: 'vps',
      name: null,
      install: true,
      temporary: true,
      via: null,
      session: 'work',
    });
    expect(q('machines-notice')?.textContent).toBe('Added vps');
    expect(q('machines-add-form')).toBeNull();
    // Refreshed at once: terminals (the machine list) and remote projects.
    expect(host.terminals.mock.calls.length).toBeGreaterThan(before);
    expect(host.remoteStates).toHaveBeenCalled();
    expect(q('machine-row-vps')?.textContent).toContain('Connecting');
  });

  it('tests, logs in, updates, renames and removes a machine from its row', async () => {
    const host = mockHost([machine({ state: 'needs_login', why: 'password expired' })]);
    await open();
    expect(q('machine-row-dev')?.textContent).toContain('Needs login');
    expect(q('machine-test-dev')?.textContent).toBe('Reconnect');

    await click('machine-login-dev');
    expect(host.terminal).toHaveBeenCalledWith({ machineLogin: 'dev' });
    expect(q('machine-feedback-dev')?.textContent).toContain('hc machine login dev');

    host.test.mockResolvedValueOnce({
      machine: 'dev',
      state: 'connected',
      why: null,
      version: '0.1.22',
      reachable: true,
      latencyMs: 640,
      git: 'git version 2.33.0',
      pmlib: '0.9.1',
      error: null,
    });
    await click('machine-test-dev');
    expect(q('machine-feedback-dev')?.textContent).toBe('Reachable · 640 ms · Git 2.33.0 · pmlib 0.9.1');

    host.update.mockResolvedValueOnce({ ok: false, error: { kind: 'timeout', message: 'hc machine timed out after 240s' } });
    await click('machine-update-dev');
    expect(q('machine-feedback-dev')?.textContent).toContain('It took too long to answer.');
    host.update.mockResolvedValueOnce({ ok: true, result: { machine: 'dev', version: 'hc 0.1.23' } });
    await click('machine-update-dev');
    expect(q('machine-feedback-dev')?.textContent).toBe('Updated to v0.1.23');

    // Escape cancels the rename and keeps the dialog open.
    await click('machine-rename-dev');
    await key('machine-rename-input-dev', 'Escape');
    expect(q('machine-rename-input-dev')).toBeNull();
    expect(q('machines-modal')).toBeTruthy();

    host.rename.mockResolvedValueOnce({ ok: true, result: { name: 'dev2' } });
    await click('machine-rename-dev');
    await type('machine-rename-input-dev', 'dev2');
    host.setList([machine({ name: 'dev2', state: 'connected' })]);
    await key('machine-rename-input-dev', 'Enter');
    expect(host.rename).toHaveBeenCalledWith('dev', 'dev2');
    expect(q('machine-row-dev2')).toBeTruthy();

    // Removing asks first.
    await click('machine-remove-dev2');
    expect(host.remove).not.toHaveBeenCalled();
    expect(q('machine-remove-confirm-dev2')?.textContent).toContain('keep running there');
    host.remove.mockResolvedValueOnce({ ok: true, result: { removed: 'dev2' } });
    host.setList([]);
    await click('machine-remove-yes-dev2');
    expect(host.remove).toHaveBeenCalledWith('dev2');
    expect(q('machine-row-dev2')).toBeNull();
    expect(q('machines-empty')).toBeTruthy();
  });

  it('only offers testing on a paired client', async () => {
    mockHost([machine({ state: 'needs_login' })], { remote: true });
    await open();
    expect(q('machine-test-dev')).toBeTruthy();
    for (const id of ['machine-login-dev', 'machine-update-dev', 'machine-rename-dev', 'machine-remove-dev', 'machines-add-open']) {
      expect(q(id), id).toBeNull();
    }
  });
});
