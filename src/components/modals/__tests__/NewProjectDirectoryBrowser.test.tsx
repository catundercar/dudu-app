// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import { NewProjectModal } from '../NewProjectModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../state/AppContext', () => ({
  useApp: () => ({
    newProjectOpen: true,
    lang: 'en',
    machines: [{ name: 'dev', state: 'connected' }],
    mergedState: { tasks: [], pms: [], quick_sessions: [] },
    setNewProjectOpen: vi.fn(),
    refreshAll: vi.fn(),
    refreshRemote: vi.fn(),
    selectProject: vi.fn(),
  }),
}));

afterEach(() => vi.restoreAllMocks());

it('browses the selected machine, filters and enters directories, then starts CP019 with the selected folder', async () => {
  const home = '/home/dev';
  const project = home + '/project';
  const iterations = project + '/iterations';
  const repoName = 'V300R005C21CP019';
  const repo = iterations + '/' + repoName;
  const listings: Record<string, string[]> = {
    '~': ['project', 'Downloads'],
    [project]: ['iterations'],
    [iterations]: [repoName],
    [repo]: [],
  };
  const list = vi.spyOn(tauriBridge, 'listDirs').mockImplementation(async (path = '~') => {
    const current = path === '~' ? home : path;
    return {
      home,
      current,
      parent: current.slice(0, current.lastIndexOf('/')),
      dirs: listings[path].map((name) => ({
        name,
        path: current + '/' + name,
        isGit: name === repoName,
      })),
    };
  });
  const start = vi
    .spyOn(tauriBridge, 'pmExec')
    .mockResolvedValue({
      code: 0,
      stdout: '{"name":"pm-CP019","terminal":"t1","slug":"CP019"}',
      stderr: '',
    });
  vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue(
    {} as Awaited<ReturnType<typeof tauriBridge.hcAttachRemoteSpace>>,
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  // jsdom does not implement the native dialog top layer.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  function input(el: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === label && !b.disabled,
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  }
  try {
    await act(async () => root.render(<NewProjectModal />));
    await click('dev');
    await click('Browse');
    expect(list).toHaveBeenCalledWith('~', 'dev');
    await act(async () => input(container.querySelector('input[type=search]')!, 'PROJ'));
    expect(container.querySelector('dialog')?.textContent).not.toContain('Downloads');
    await click('project');
    await click('iterations');
    await click(repoName + 'Git');
    expect(list).toHaveBeenLastCalledWith(repo, 'dev');
    await click('Select current directory');
    expect(container.querySelector('dialog')).toBeNull();
    const name = container.querySelector<HTMLInputElement>('#dudu-new-name-input')!;
    expect(name.value).toBe(repoName);
    await act(async () => input(name, 'CP019'));
    await act(async () =>
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(start).toHaveBeenCalledWith(
      [
        'start',
        '--folder',
        repo,
        '--name',
        'CP019',
        '--kind',
        'claude',
        '--no-app-space',
        '--json',
      ],
      'dev',
      null,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  }
});
