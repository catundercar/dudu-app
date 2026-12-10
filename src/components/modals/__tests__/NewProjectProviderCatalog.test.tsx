// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmStatePayload } from '../../../bridge/types';
import { mergeMachineStates } from '../../../domain';
import { NewProjectModal } from '../NewProjectModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const localStateFixture: PmStatePayload = {
  home: '/Users/user/.dudu',
  lang: 'en',
  provider_catalog: {
    labels: {
      agy: 'Studio AGY',
      codex: 'Codex Studio',
    },
    agents: [
      {
        kind: 'agy',
        label: 'AGY Primary',
        models: ['gemini-4-neon'],
      },
      {
        kind: 'kimi',
        label: 'Kimi Code',
        primary: true,
        models: ['kimi-k2'],
      },
    ],
    profiles: [
      { name: 'k-pro', label: 'Kimi Pro', kind: 'kimi', model: 'kimi-k2-pro', effort: 'high' },
      { name: 'empty', label: 'No Model', kind: 'kimi' },
    ],
  },
  pms: [],
  tasks: [],
  quick_sessions: [],
  events: [],
};

const devStateFixture: PmStatePayload = {
  home: '/home/dev/.dudu',
  lang: 'en',
  provider_catalog: {
    labels: {
      agy: 'Dev AGY',
    },
    agents: [
      {
        kind: 'dev-bot',
        label: 'Dev Bot',
        models: ['dev-model-1'],
      },
    ],
    profiles: [{ name: 'dev-fast', kind: 'agy', model: 'dev-agy-fast' }],
  },
  pms: [],
  tasks: [],
  quick_sessions: [],
  events: [],
};

const legacyStateFixture: PmStatePayload = {
  home: '/home/legacy/.dudu',
  lang: 'en',
  pms: [],
  tasks: [],
  quick_sessions: [],
  events: [],
};

const remoteStatesFixture: Record<string, PmStatePayload> = {
  dev: devStateFixture,
  legacy: legacyStateFixture,
};

const mergedStateFixture = mergeMachineStates(localStateFixture, remoteStatesFixture);

vi.mock('../../../state/AppContext', () => ({
  useApp: () => ({
    newProjectOpen: true,
    lang: 'en',
    machines: [
      { name: 'dev', target: 'ssh:dev', id: 'm-dev', host: 'dev', version: '0.1', state: 'connected' },
      { name: 'legacy', target: 'ssh:legacy', id: 'm-leg', host: 'legacy', version: '0.1', state: 'connected' },
    ],
    localState: localStateFixture,
    remoteStates: remoteStatesFixture,
    mergedState: mergedStateFixture,
    setNewProjectOpen: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshRemote: vi.fn().mockResolvedValue(undefined),
    selectProject: vi.fn(),
  }),
}));

afterEach(() => vi.restoreAllMocks());

function setInputValue(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('NewProjectModal provider_catalog integration', () => {
  it('renders per-machine custom provider labels & presets, falls back to claude on machine switch, and submits real --kind/--model', async () => {
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{"ok":true,"slug":"alpha","name":"pm-alpha","terminal":"t1"}',
      stderr: '',
    });
    vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue(
      {} as Awaited<ReturnType<typeof tauriBridge.hcAttachRemoteSpace>>,
    );

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    const findButtonByText = (text: string) =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === text && !b.disabled,
      );

    try {
      await act(async () => root.render(<NewProjectModal />));

      // Local machine shows renamed built-ins + custom 'kimi' provider
      const localAgyBtn = container.querySelector<HTMLButtonElement>('[data-provider-kind="agy"]');
      const localCodexBtn = container.querySelector<HTMLButtonElement>('[data-provider-kind="codex"]');
      const localKimiBtn = container.querySelector<HTMLButtonElement>('[data-provider-kind="kimi"]');
      expect(localAgyBtn?.textContent?.trim()).toBe('AGY Primary');
      expect(localCodexBtn?.textContent?.trim()).toBe('Codex Studio');
      expect(localKimiBtn?.textContent?.trim()).toBe('Kimi Code');
      expect(container.querySelector('[data-provider-kind="dev-bot"]')).toBeNull();

      // Select custom 'kimi' provider and pick profile-derived preset
      await act(async () => localKimiBtn!.click());
      expect(localKimiBtn?.getAttribute('aria-checked')).toBe('true');

      const kimiProChip = findButtonByText('Kimi Pro · kimi-k2-pro');
      expect(kimiProChip).toBeDefined();
      expect(findButtonByText('No Model')).toBeUndefined();
      await act(async () => kimiProChip!.click());

      const modelInput = container.querySelector<HTMLInputElement>('#dudu-new-model-input')!;
      expect(modelInput.value).toBe('kimi-k2-pro');

      // Switch to remote 'dev': local custom 'kimi' does not exist -> falls back to 'claude'
      const devMachineBtn = findButtonByText('dev');
      expect(devMachineBtn).toBeDefined();
      await act(async () => devMachineBtn!.click());

      expect(container.querySelector('[data-provider-kind="kimi"]')).toBeNull();
      expect(container.querySelector('[data-provider-kind="dev-bot"]')?.textContent?.trim()).toBe('Dev Bot');
      expect(container.querySelector('[data-provider-kind="agy"]')?.textContent?.trim()).toBe('Dev AGY');
      expect(container.querySelector('[data-provider-kind="claude"]')?.getAttribute('aria-checked')).toBe('true');
      expect(modelInput.value).toBe('');

      // Switch to 'legacy' (no provider_catalog): degrades to default built-ins
      const legacyMachineBtn = findButtonByText('legacy');
      expect(legacyMachineBtn).toBeDefined();
      await act(async () => legacyMachineBtn!.click());
      expect(container.querySelector('[data-provider-kind="agy"]')?.textContent?.trim()).toBe('agy');
      expect(container.querySelector('[data-provider-kind="codex"]')?.textContent?.trim()).toBe('Codex');
      expect(container.querySelector('[data-provider-kind="dev-bot"]')).toBeNull();
      expect(container.querySelector('[data-provider-kind="kimi"]')).toBeNull();

      // Switch back to Local, select custom 'Kimi Code' + 'Kimi Pro · kimi-k2-pro', submit -> real kind/model sent
      const localMachineBtn = findButtonByText('Local');
      expect(localMachineBtn).toBeDefined();
      await act(async () => localMachineBtn!.click());

      const kimiAgain = container.querySelector<HTMLButtonElement>('[data-provider-kind="kimi"]')!;
      await act(async () => kimiAgain.click());
      const kimiProAgain = findButtonByText('Kimi Pro · kimi-k2-pro')!;
      await act(async () => kimiProAgain.click());

      const nameInput = container.querySelector<HTMLInputElement>('#dudu-new-name-input')!;
      await act(async () => setInputValue(nameInput, 'Alpha'));
      await act(async () =>
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
      );

      expect(pmExecSpy).toHaveBeenCalledWith(
        ['start', '--name', 'Alpha', '--kind', 'kimi', '--model', 'kimi-k2-pro', '--json'],
        null,
        null,
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('submits real built-in --kind and profile --model for a renamed remote provider', async () => {
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{"ok":true,"slug":"remote-agy","name":"pm-remote-agy","terminal":"t2"}',
      stderr: '',
    });
    vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue(
      {} as Awaited<ReturnType<typeof tauriBridge.hcAttachRemoteSpace>>,
    );

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    const findButtonByText = (text: string) =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === text && !b.disabled,
      );

    try {
      await act(async () => root.render(<NewProjectModal />));

      await act(async () => findButtonByText('dev')!.click());
      const devAgyBtn = container.querySelector<HTMLButtonElement>('[data-provider-kind="agy"]')!;
      expect(devAgyBtn.textContent?.trim()).toBe('Dev AGY');
      await act(async () => devAgyBtn.click());

      const devFastChip = findButtonByText('dev-fast · dev-agy-fast');
      expect(devFastChip).toBeDefined();
      await act(async () => devFastChip!.click());

      const nameInput = container.querySelector<HTMLInputElement>('#dudu-new-name-input')!;
      await act(async () => setInputValue(nameInput, 'RemoteAgy'));
      await act(async () =>
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
      );

      expect(pmExecSpy).toHaveBeenCalledWith(
        [
          'start',
          '--name',
          'RemoteAgy',
          '--kind',
          'agy',
          '--model',
          'dev-agy-fast',
          '--no-app-space',
          '--json',
        ],
        'dev',
        null,
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
